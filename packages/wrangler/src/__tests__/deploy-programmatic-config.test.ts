import * as fs from "node:fs";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearOutputFilePath } from "../output";
import { fetchSecrets } from "../utils/fetch-secrets";
import { mockAccountId, mockApiToken } from "./helpers/mock-account-id";
import { mockConsoleMethods } from "./helpers/mock-console";
import { clearDialogs } from "./helpers/mock-dialogs";
import { useMockIsTTY } from "./helpers/mock-istty";
import { mockUploadWorkerRequest } from "./helpers/mock-upload-worker";
import { mockGetSettings } from "./helpers/mock-worker-settings";
import {
	mockGetWorkerSubdomain,
	mockSubDomainRequest,
} from "./helpers/mock-workers-subdomain";
import { createFetchResult, msw, mswSuccessDeployments } from "./helpers/msw";
import { mswListNewDeploymentsLatestFull } from "./helpers/msw/handlers/versions";
import { runInTempDir } from "./helpers/run-in-tmp";
import { runWrangler } from "./helpers/run-wrangler";
import type { Config } from "@cloudflare/workers-utils";

vi.mock("../utils/fetch-secrets");

/**
 * Write a programmatic config file (cf.config.ts) to disk.
 * Exports a plain object — no `defineConfig` wrapper needed since
 * loadProgrammaticConfig accepts both.
 */
function writeProgrammaticConfig(
	config: Record<string, unknown>,
	configPath = "./cf.config.ts"
) {
	fs.writeFileSync(
		configPath,
		`export default ${JSON.stringify(config, null, 2)};`,
		"utf-8"
	);
}

/** Write a minimal ESM worker source file */
function writeWorkerSource(entrypoint = "./index.js") {
	fs.writeFileSync(
		entrypoint,
		`export default { async fetch() { return new Response("ok"); } };`
	);
}

function mockDeploymentsListRequest() {
	msw.use(...mswSuccessDeployments);
}

function mockLastDeploymentRequest() {
	msw.use(
		http.get(
			"*/accounts/:accountId/workers/services/:scriptName",
			({ params }) => {
				const tag = `tag:${params["scriptName"]}`;
				return HttpResponse.json(
					createFetchResult({
						default_environment: {
							script: { last_deployed_from: "wrangler", tag },
						},
					})
				);
			},
			{ once: true }
		)
	);
}

const mockPatchScriptSettings = () => {
	msw.use(
		http.patch(
			`*/accounts/:accountId/workers/scripts/:scriptName/script-settings`,
			async ({ request }) => {
				return HttpResponse.json(
					createFetchResult(await request.clone().json())
				);
			}
		)
	);
};

function mockPublishRoutesRequest({
	routes = [],
	expectedScriptName = "test-name",
}: {
	routes: Config["routes"];
	expectedScriptName?: string;
}) {
	msw.use(
		http.put(
			`*/accounts/:accountId/workers/scripts/:scriptName/routes`,
			async ({ request, params }) => {
				expect(params.accountId).toEqual("some-account-id");
				expect(params.scriptName).toEqual(expectedScriptName);
				const body = await request.json();
				expect(body).toEqual(
					routes.map((route) =>
						typeof route !== "object" ? { pattern: route } : route
					)
				);
				return HttpResponse.json(createFetchResult(null));
			},
			{ once: true }
		)
	);
}

describe("deploy with programmatic config (cf.config.ts)", () => {
	mockAccountId();
	mockApiToken();
	runInTempDir();
	const { setIsTTY } = useMockIsTTY();
	const std = mockConsoleMethods();

	beforeEach(() => {
		vi.stubGlobal("setTimeout", (fn: () => void) => {
			setImmediate(fn);
		});
		setIsTTY(true);
		mockLastDeploymentRequest();
		mockDeploymentsListRequest();
		mockPatchScriptSettings();
		mockGetSettings();
		msw.use(...mswListNewDeploymentsLatestFull);
		msw.use(
			http.get("*/accounts/:accountId/r2/buckets/:bucketName", async () => {
				return HttpResponse.json(createFetchResult({}));
			})
		);
		vi.mocked(fetchSecrets).mockResolvedValue([]);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		clearDialogs();
		clearOutputFilePath();
	});

	it("should deploy a basic worker", async () => {
		writeProgrammaticConfig({
			name: "test-name",
			entrypoint: "./index.js",
			compatibilityDate: "2024-01-01",
		});
		writeWorkerSource();
		mockUploadWorkerRequest({
			expectedCompatibilityDate: "2024-01-01",
		});
		mockSubDomainRequest();
		mockGetWorkerSubdomain({ enabled: true });

		await runWrangler("deploy");

		expect(std.out).toContain("Uploaded test-name");
		expect(std.out).toContain("test-name.test-sub-domain.workers.dev");
		expect(std.err).toMatchInlineSnapshot(`""`);
	});

	it("should deploy with a KV binding", async () => {
		writeProgrammaticConfig({
			name: "test-name",
			entrypoint: "./index.js",
			compatibilityDate: "2024-01-01",
			env: {
				MY_KV: { type: "kv_namespace", id: "kv-id-123" },
			},
		});
		writeWorkerSource();
		mockUploadWorkerRequest({
			expectedBindings: [
				{ type: "kv_namespace", name: "MY_KV", namespace_id: "kv-id-123" },
			],
		});
		mockSubDomainRequest();
		mockGetWorkerSubdomain({ enabled: true });

		await runWrangler("deploy");

		expect(std.out).toContain("Uploaded test-name");
		expect(std.err).toMatchInlineSnapshot(`""`);
	});

	it("should deploy with multiple binding types", async () => {
		writeProgrammaticConfig({
			name: "test-name",
			entrypoint: "./index.js",
			compatibilityDate: "2024-01-01",
			env: {
				MY_KV: { type: "kv_namespace", id: "kv-id" },
				MY_R2: { type: "r2_bucket", bucket_name: "my-bucket" },
				MY_VAR: { type: "plain_text", value: "hello world" },
			},
		});
		writeWorkerSource();
		mockUploadWorkerRequest({
			expectedBindings: [
				{ type: "kv_namespace", name: "MY_KV", namespace_id: "kv-id" },
				{ type: "r2_bucket", name: "MY_R2", bucket_name: "my-bucket" },
				{ type: "plain_text", name: "MY_VAR", text: "hello world" },
			],
		});
		mockSubDomainRequest();
		mockGetWorkerSubdomain({ enabled: true });

		await runWrangler("deploy");

		expect(std.out).toContain("Uploaded test-name");
		expect(std.err).toMatchInlineSnapshot(`""`);
	});

	it("should deploy with route triggers", async () => {
		writeProgrammaticConfig({
			name: "test-name",
			entrypoint: "./index.js",
			compatibilityDate: "2024-01-01",
			triggers: [
				{ type: "route", pattern: "example.com/api/*" },
				{ type: "workers.dev", enabled: true },
			],
		});
		writeWorkerSource();
		mockUploadWorkerRequest();
		mockSubDomainRequest();
		mockGetWorkerSubdomain({ enabled: true });
		mockPublishRoutesRequest({
			routes: ["example.com/api/*"],
		});

		await runWrangler("deploy");

		expect(std.out).toContain("Uploaded test-name");
		expect(std.out).toContain("example.com/api/*");
		expect(std.err).toMatchInlineSnapshot(`""`);
	});
});
