import assert from "node:assert";
import {
	convertConfigToBindings,
	convertWorkerMetadataBindingsToFlatBindings,
} from "../api/startDevWorker/utils";
import { getSubdomainValuesAPIMock } from "../triggers/deploy";
import {
	diffJsonObjects,
	isModifiedDiffValue,
	isNonDestructive,
} from "../utils/diff-json";
import type { JsonLike } from "../utils/diff-json";
import type { fetchWorkerConfig } from "../utils/download-worker-config";
import type {
	Binding,
	CfTailConsumer,
	Config,
	Observability,
	RawConfig,
	Route,
	Trigger,
} from "@cloudflare/workers-utils";

// ============================================================================
// DeployableConfig: canonical format for deploy comparison
// ============================================================================

/**
 * Deploy-relevant configuration in canonical WorkerConfig shape.
 * Both local config (Config/WorkerConfig) and remote API responses are
 * normalized to this format before comparison.
 *
 * Uses flat bindings (Record<string, Binding>) keyed by binding name —
 * the same format as WorkerConfig.env / StartDevWorkerInput.bindings.
 */
export interface DeployableConfig {
	name?: string;
	env?: Record<string, Binding>;
	triggers?: Trigger[];
	compatibilityDate?: string;
	compatibilityFlags?: string[];
	tailConsumers?: CfTailConsumer[];
	deploy?: {
		observability?: Observability;
		placement?: Config["placement"];
		limits?: Config["limits"];
	};
}

// ============================================================================
// Converters: Config / API → DeployableConfig
// ============================================================================

/**
 * Local-only fields that exist on config bindings but not in remote API
 * responses. Stripped before comparison to prevent false diffs.
 */
const LOCAL_ONLY_BINDING_FIELDS = [
	"remote",
	"preview_id",
	"preview_database_id",
	"preview_bucket_name",
] as const;

function stripLocalOnlyBindingFields(
	bindings: Record<string, Binding>
): Record<string, Binding> {
	const result: Record<string, Binding> = {};
	for (const [name, binding] of Object.entries(bindings)) {
		const cleaned = { ...binding } as Record<string, unknown>;
		for (const field of LOCAL_ONLY_BINDING_FIELDS) {
			delete cleaned[field];
		}
		result[name] = cleaned as Binding;
	}
	return result;
}

/**
 * Convert a resolved local Config into the canonical DeployableConfig format.
 */
export function configToDeployable(
	config: Config,
	allRoutes?: Route[]
): DeployableConfig {
	const routes = allRoutes ?? config.routes ?? [];
	const subdomainValues = getSubdomainValuesAPIMock(
		config.workers_dev,
		config.preview_urls,
		routes
	);

	const triggers: Trigger[] = [];

	triggers.push({
		type: "workers.dev",
		enabled: subdomainValues.workers_dev,
		previews: subdomainValues.preview_urls,
	});

	for (const route of routes) {
		if (typeof route === "string") {
			triggers.push({ type: "route", pattern: route });
		} else {
			triggers.push({ type: "route", ...route });
		}
	}

	for (const cron of config.triggers?.crons ?? []) {
		triggers.push({ type: "cron", cron });
	}

	const flatBindings = convertConfigToBindings(config, {
		usePreviewIds: false,
	});

	return {
		name: config.name,
		env: stripLocalOnlyBindingFields(flatBindings),
		triggers,
		compatibilityDate: config.compatibility_date,
		compatibilityFlags: config.compatibility_flags,
		tailConsumers: config.tail_consumers,
		deploy: {
			observability: normalizeObservability(config.observability),
			placement: config.placement,
			limits: config.limits,
		},
	};
}

/**
 * The return type of fetchWorkerConfig.
 */
type APIWorkerData = Awaited<ReturnType<typeof fetchWorkerConfig>>;

/**
 * Convert raw API response data into the canonical DeployableConfig format.
 */
export function apiResponseToDeployable(
	apiData: APIWorkerData,
	name: string
): DeployableConfig {
	const flatBindings = convertWorkerMetadataBindingsToFlatBindings(
		apiData.bindings
	);

	const triggers: Trigger[] = [];

	triggers.push({
		type: "workers.dev",
		enabled: apiData.subdomainStatus.enabled,
		previews: apiData.subdomainStatus.previews_enabled,
	});

	for (const route of apiData.routes) {
		triggers.push({
			type: "route",
			pattern: route.pattern,
			zone_name: route.zone_name,
		});
	}

	for (const domain of apiData.customDomains) {
		triggers.push({
			type: "route",
			pattern: domain.hostname as string,
			zone_name: domain.zone_name,
			custom_domain: true,
		});
	}

	for (const schedule of apiData.cronTriggers.schedules) {
		triggers.push({ type: "cron", cron: schedule.cron });
	}

	return {
		name,
		env: flatBindings,
		triggers,
		compatibilityDate:
			apiData.serviceEnvMetadata.script.compatibility_date ?? undefined,
		compatibilityFlags: apiData.serviceEnvMetadata.script.compatibility_flags,
		tailConsumers:
			apiData.serviceEnvMetadata.script.tail_consumers ?? undefined,
		deploy: {
			observability: normalizeObservability(
				apiData.serviceEnvMetadata.script.observability
			),
			placement: apiData.serviceEnvMetadata.script.placement_mode
				? { mode: apiData.serviceEnvMetadata.script.placement_mode }
				: undefined,
			limits: apiData.serviceEnvMetadata.script.limits,
		},
	};
}

// ============================================================================
// Observability normalization
// ============================================================================

function normalizeObservability(
	obs: RawConfig["observability"]
): Observability {
	const enabled = obs?.enabled === true;

	const fullDefaults = {
		enabled,
		head_sampling_rate: 1,
		logs: {
			enabled,
			head_sampling_rate: 1,
			invocation_logs: true,
			persist: true,
		},
		traces: { enabled: false, persist: true, head_sampling_rate: 1 },
	} as const;

	if (!obs) {
		return fullDefaults;
	}

	const normalized = structuredClone(obs);

	const fillUndefinedFields = (
		target: Record<string, unknown>,
		defaults: Record<string, unknown>
	) => {
		for (const [key, value] of Object.entries(defaults)) {
			if (target[key] === undefined) {
				target[key] = value;
			} else if (
				typeof value === "object" &&
				value !== null &&
				typeof target[key] === "object" &&
				target[key] !== null
			) {
				fillUndefinedFields(
					target[key] as Record<string, unknown>,
					value as Record<string, unknown>
				);
			}
		}
	};

	fillUndefinedFields(normalized as Record<string, unknown>, fullDefaults);

	return normalized;
}

// ============================================================================
// Diff computation
// ============================================================================

export type ConfigDiff = {
	diff: Record<string, JsonLike> | null;
	nonDestructive: boolean;
};

/**
 * Computes the difference between a remote and local DeployableConfig.
 */
export function getRemoteConfigDiff(
	remoteConfig: DeployableConfig,
	localConfig: DeployableConfig
): ConfigDiff {
	const diff = diffJsonObjects(
		remoteConfig as unknown as Record<string, JsonLike>,
		localConfig as unknown as Record<string, JsonLike>
	);

	return {
		diff,
		nonDestructive: isNonDestructive(diff),
	};
}

// ============================================================================
// Patch generation
// ============================================================================

/**
 * Extract old/remote values from a diff to produce a patch object.
 * The patch is in DeployableConfig shape (same structure as the diff input).
 */
export function getConfigPatch(
	configDiff: ConfigDiff["diff"],
	targetEnvironment?: string | undefined
): Record<string, JsonLike> {
	const patchObj: Record<string, JsonLike> = {};
	populateConfigPatch(configDiff, patchObj, targetEnvironment);
	return patchObj;
}

/**
 * Convert a DeployableConfig-shaped patch into a RawConfig patch suitable
 * for `experimental_patchConfig` (writing back to wrangler.json/jsonc).
 *
 * @param patch The DeployableConfig-shaped patch from getConfigPatch
 * @param remoteBindings Full remote bindings for type lookup on partial patches
 */
export function convertPatchToRawConfig(
	patch: Record<string, JsonLike>,
	remoteBindings: Record<string, Binding>
): RawConfig {
	const rawConfig: RawConfig = {};

	// Convert env (flat bindings) → grouped config fields
	if (patch.env && typeof patch.env === "object" && !Array.isArray(patch.env)) {
		const envPatch = patch.env as Record<string, Record<string, unknown>>;
		for (const [bindingName, partialBinding] of Object.entries(envPatch)) {
			const fullBinding = remoteBindings[bindingName];
			const bindingType =
				fullBinding?.type ?? (partialBinding as Record<string, unknown>).type;
			if (typeof bindingType === "string") {
				addBindingToRawConfig(
					rawConfig,
					bindingName,
					bindingType,
					partialBinding
				);
			}
		}
	}

	// Convert triggers → routes, workers_dev, preview_urls, triggers.crons
	if (Array.isArray(patch.triggers)) {
		for (const trigger of patch.triggers) {
			if (!trigger || typeof trigger !== "object") {
				continue;
			}
			const t = trigger as Record<string, unknown>;
			if (t.type === "route") {
				rawConfig.routes ??= [];
				const { type: _, ...rest } = t;
				if (Object.keys(rest).length === 1 && "pattern" in rest) {
					(rawConfig.routes as Route[]).push(rest.pattern as string);
				} else {
					(rawConfig.routes as Route[]).push(rest as Route);
				}
			} else if (t.type === "cron") {
				rawConfig.triggers ??= { crons: [] };
				rawConfig.triggers.crons ??= [];
				rawConfig.triggers.crons.push(t.cron as string);
			} else if (t.type === "workers.dev") {
				rawConfig.workers_dev = t.enabled as boolean;
				rawConfig.preview_urls = t.previews as boolean;
			}
		}
	}

	// Flatten deploy → top-level
	if (
		patch.deploy &&
		typeof patch.deploy === "object" &&
		!Array.isArray(patch.deploy)
	) {
		const deploy = patch.deploy as Record<string, unknown>;
		if (deploy.observability !== undefined) {
			rawConfig.observability = deploy.observability as Observability;
		}
		if (deploy.placement !== undefined) {
			rawConfig.placement = deploy.placement as Config["placement"];
		}
		if (deploy.limits !== undefined) {
			rawConfig.limits = deploy.limits as Config["limits"];
		}
	}

	// camelCase → snake_case
	if (patch.compatibilityDate !== undefined) {
		rawConfig.compatibility_date = patch.compatibilityDate as string;
	}
	if (patch.compatibilityFlags !== undefined) {
		rawConfig.compatibility_flags = patch.compatibilityFlags as string[];
	}
	if (patch.tailConsumers !== undefined) {
		rawConfig.tail_consumers =
			patch.tailConsumers as unknown as CfTailConsumer[];
	}
	if (patch.name !== undefined) {
		rawConfig.name = patch.name as string;
	}

	return rawConfig;
}

// ============================================================================
// Binding → RawConfig grouping (inverse of convertConfigToBindings)
// ============================================================================

function addBindingToRawConfig(
	config: RawConfig,
	name: string,
	type: string,
	fields: Record<string, unknown>
): void {
	// Strip `type` from the fields — it's used for routing, not stored in config
	const { type: _, ...rest } = fields;

	switch (type) {
		case "plain_text":
		case "json":
			config.vars ??= {};
			config.vars[name] = rest.value as string;
			break;
		case "kv_namespace":
			config.kv_namespaces ??= [];
			config.kv_namespaces.push({
				binding: name,
				...rest,
			} as (typeof config.kv_namespaces)[number]);
			break;
		case "d1":
			config.d1_databases ??= [];
			config.d1_databases.push({
				binding: name,
				...rest,
			} as (typeof config.d1_databases)[number]);
			break;
		case "r2_bucket":
			config.r2_buckets ??= [];
			config.r2_buckets.push({
				binding: name,
				...rest,
			} as (typeof config.r2_buckets)[number]);
			break;
		case "service":
			config.services ??= [];
			config.services.push({
				binding: name,
				...rest,
			} as (typeof config.services)[number]);
			break;
		case "queue":
			config.queues ??= {};
			config.queues.producers ??= [];
			config.queues.producers.push({
				binding: name,
				queue: (rest as Record<string, unknown>).queue_name as string,
				...rest,
			} as NonNullable<typeof config.queues.producers>[number]);
			break;
		case "durable_object_namespace":
			config.durable_objects ??= { bindings: [] };
			config.durable_objects.bindings.push({
				name,
				...rest,
			} as (typeof config.durable_objects.bindings)[number]);
			break;
		case "workflow":
			config.workflows ??= [];
			config.workflows.push({
				binding: name,
				...rest,
			} as (typeof config.workflows)[number]);
			break;
		case "vectorize":
			config.vectorize ??= [];
			config.vectorize.push({
				binding: name,
				...rest,
			} as (typeof config.vectorize)[number]);
			break;
		case "hyperdrive":
			config.hyperdrive ??= [];
			config.hyperdrive.push({
				binding: name,
				...rest,
			} as (typeof config.hyperdrive)[number]);
			break;
		case "analytics_engine":
			config.analytics_engine_datasets ??= [];
			config.analytics_engine_datasets.push({
				binding: name,
				...rest,
			} as (typeof config.analytics_engine_datasets)[number]);
			break;
		case "dispatch_namespace":
			config.dispatch_namespaces ??= [];
			config.dispatch_namespaces.push({
				binding: name,
				...rest,
			} as (typeof config.dispatch_namespaces)[number]);
			break;
		case "mtls_certificate":
			config.mtls_certificates ??= [];
			config.mtls_certificates.push({
				binding: name,
				...rest,
			} as (typeof config.mtls_certificates)[number]);
			break;
		case "pipeline":
			config.pipelines ??= [];
			config.pipelines.push({
				binding: name,
				...rest,
			} as (typeof config.pipelines)[number]);
			break;
		case "secrets_store_secret":
			config.secrets_store_secrets ??= [];
			config.secrets_store_secrets.push({
				binding: name,
				...rest,
			} as (typeof config.secrets_store_secrets)[number]);
			break;
		case "send_email":
			config.send_email ??= [];
			config.send_email.push({
				name,
				...rest,
			} as (typeof config.send_email)[number]);
			break;
		case "logfwdr":
			config.logfwdr ??= { bindings: [] };
			config.logfwdr.bindings.push({
				name,
				...rest,
			} as (typeof config.logfwdr.bindings)[number]);
			break;
		case "ratelimit":
			config.ratelimits ??= [];
			config.ratelimits.push({
				name,
				...rest,
			} as (typeof config.ratelimits)[number]);
			break;
		case "unsafe_hello_world":
			config.unsafe_hello_world ??= [];
			config.unsafe_hello_world.push({
				binding: name,
				...rest,
			} as (typeof config.unsafe_hello_world)[number]);
			break;
		case "worker_loader":
			config.worker_loaders ??= [];
			config.worker_loaders.push({
				binding: name,
				...rest,
			} as (typeof config.worker_loaders)[number]);
			break;
		case "vpc_service":
			config.vpc_services ??= [];
			config.vpc_services.push({
				binding: name,
				...rest,
			} as (typeof config.vpc_services)[number]);
			break;
		case "browser":
			config.browser = { binding: name, ...rest } as typeof config.browser;
			break;
		case "ai":
			config.ai = { binding: name, ...rest } as typeof config.ai;
			break;
		case "images":
			config.images = { binding: name, ...rest } as typeof config.images;
			break;
		case "media":
			config.media = { binding: name, ...rest } as typeof config.media;
			break;
		case "version_metadata":
			config.version_metadata = {
				binding: name,
			} as typeof config.version_metadata;
			break;
		case "assets":
			config.assets = { binding: name } as typeof config.assets;
			break;
		default:
			if (type.startsWith("unsafe_")) {
				config.unsafe ??= {};
				config.unsafe.bindings ??= [];
				config.unsafe.bindings.push({
					name,
					type: type.replace("unsafe_", ""),
					...rest,
				} as (typeof config.unsafe.bindings)[number]);
			}
			break;
	}
}

// ============================================================================
// Patch extraction helpers (generic diff walker)
// ============================================================================

function populateConfigPatch(
	diff: JsonLike,
	patchObj: Record<string, JsonLike> | JsonLike[],
	targetEnvironment?: string
): void {
	if (!diff || typeof diff !== "object") {
		return;
	}

	if (Array.isArray(diff)) {
		assert(Array.isArray(patchObj));
		return populateConfigPatchArray(diff, patchObj);
	}

	assert(!Array.isArray(patchObj));
	return populateConfigPatchObject(diff, patchObj, targetEnvironment);
}

function populateConfigPatchArray(diff: JsonLike[], patchArray: JsonLike[]) {
	const elementsToAppend: JsonLike[] = [];

	Object.values(diff).forEach((element) => {
		if (!Array.isArray(element)) {
			return;
		}

		if (element.length === 1 && element[0] === " ") {
			patchArray.push({});
			return;
		}

		if (element.length === 2) {
			if (element[0] === "-") {
				elementsToAppend.push(element[1]);
				return;
			}

			if (element[0] === "~" && element[1]) {
				const patchEl = {};
				populateConfigPatch(element[1], patchEl);
				patchArray.push(patchEl);
				return;
			}
		}
	});
	elementsToAppend.forEach((el) => patchArray.push(el));
}

function populateConfigPatchObject(
	diff: { [id: string]: JsonLike },
	patchObj: Record<string, JsonLike>,
	targetEnvironment?: string
) {
	const getEnvObj = (targetEnv: string) => {
		patchObj.env ??= {};
		const patchObjEnv = patchObj.env as Record<string, Record<string, unknown>>;
		patchObjEnv[targetEnv] ??= {};
		return patchObjEnv[targetEnv];
	};
	Object.keys(diff)
		.filter((key) => diff[key] && typeof diff[key] === "object")
		.forEach((key) => {
			if (isModifiedDiffValue(diff[key])) {
				if (targetEnvironment) {
					getEnvObj(targetEnvironment)[key] = diff[key].__old;
				} else {
					patchObj[key] = diff[key].__old;
				}
				return;
			}

			if (targetEnvironment) {
				getEnvObj(targetEnvironment)[key] ??= Array.isArray(diff[key])
					? []
					: {};
			} else {
				patchObj[key] ??= Array.isArray(diff[key]) ? [] : {};
			}

			Object.entries(diff[key] as Record<string, JsonLike>).forEach(
				([entryKey, entryValue]) => {
					if (entryKey.endsWith("__deleted")) {
						let patchObjectToUpdate = patchObj[key] as Record<string, unknown>;
						if (targetEnvironment) {
							const envObj = getEnvObj(targetEnvironment);
							envObj[key] ??= {};
							patchObjectToUpdate = envObj[key] as Record<string, unknown>;
						}
						patchObjectToUpdate[entryKey.replace("__deleted", "")] = entryValue;
						return;
					}
				}
			);

			if (diff[key] && typeof diff[key] === "object") {
				populateConfigPatch(
					diff[key],
					(targetEnvironment
						? getEnvObj(targetEnvironment)[key]
						: patchObj[key]) as Record<string, JsonLike> | JsonLike[]
				);
				return;
			}
		});
}
