import { defaultWranglerConfig } from "@cloudflare/workers-utils";
import type {
	Binding,
	Config,
	Route,
	StartDevWorkerInput,
	WorkerConfig,
} from "@cloudflare/workers-utils";

/**
 * Adapter: converts a WorkerConfig (programmatic config) into a Config object
 * so that the existing deploy pipeline (and other commands) can work unchanged.
 *
 * Bindings are NOT round-tripped through Config's per-type arrays. Instead,
 * the flat bindings from WorkerConfig.env are returned separately and passed
 * as `resolvedBindings` to deploy(), bypassing getBindings(config).
 *
 * Only the Config fields that are read directly by deploy.ts (not via
 * getBindings) are populated from the flat bindings: vars, durable_objects,
 * workflows, containers, tail_consumers, streaming_tail_consumers, queues.
 */

export interface WorkerConfigAdapterResult {
	config: Config;
	/** Flat bindings to pass as resolvedBindings, bypassing getBindings(config). */
	resolvedBindings: NonNullable<StartDevWorkerInput["bindings"]>;
}

/**
 * Convert a WorkerConfig into a Config object + flat bindings.
 *
 * The Config is populated with non-binding fields (triggers, build settings,
 * deploy settings, etc.) plus the small subset of binding-related fields that
 * deploy.ts reads directly from Config (vars, durable_objects, workflows, queues).
 *
 * The full flat bindings are returned separately as resolvedBindings.
 */
export function workerConfigToConfig(
	workerConfig: WorkerConfig,
	configPath: string,
	env?: string
): WorkerConfigAdapterResult {
	const bindings = workerConfig.env ?? {};

	// Convert triggers to Config shape
	const triggers = workerConfig.triggers ?? [];
	const workersDev = triggers.find((t) => t.type === "workers.dev") as
		| { type: "workers.dev"; enabled?: boolean; previews?: boolean }
		| undefined;
	const cronTriggers = triggers
		.filter((t) => t.type === "cron")
		.map((t) => (t as { type: "cron"; cron: string }).cron);
	const routeTriggers = triggers.filter((t) => t.type === "route");
	const queueConsumers = triggers.filter((t) => t.type === "queue-consumer");

	// Convert route triggers to Config routes
	const routes: Route[] | undefined =
		routeTriggers.length > 0
			? routeTriggers.map((t): Route => {
					const { type: _, ...rest } = t as { type: "route" } & Record<
						string,
						unknown
					>;
					if (Object.keys(rest).length === 1 && "pattern" in rest) {
						return rest.pattern as string;
					}
					return rest as Route;
				})
			: undefined;

	// Extract the few binding-related fields deploy.ts reads directly from Config
	const { vars, durable_objects, workflows, queues } =
		extractDirectConfigBindings(bindings, queueConsumers);

	const config: Config = {
		...defaultWranglerConfig,

		// Computed fields
		configPath,
		userConfigPath: configPath,
		topLevelName: workerConfig.name,
		definedEnvironments: env ? [env] : undefined,
		targetEnvironment: env,

		// Core identity
		name: workerConfig.name,
		main: workerConfig.entrypoint,
		compatibility_date: workerConfig.compatibilityDate,
		compatibility_flags: workerConfig.compatibilityFlags ?? [],
		compliance_region: workerConfig.complianceRegion,

		// Triggers
		workers_dev: workersDev?.enabled,
		preview_urls: workersDev?.previews,
		routes,
		triggers: {
			crons: cronTriggers.length > 0 ? cronTriggers : undefined,
		},

		// Binding-related fields read directly by deploy.ts
		vars,
		durable_objects,
		workflows,
		queues,

		// Deploy-only settings
		logpush: workerConfig.deploy?.logpush,
		placement: workerConfig.deploy?.placement,
		limits: workerConfig.deploy?.limits,
		observability: workerConfig.deploy?.observability,
		upload_source_maps: workerConfig.deploy?.uploadSourceMaps,
		keep_vars: workerConfig.deploy?.keepVars,

		// Build settings
		find_additional_modules: workerConfig.build?.findAdditionalModules,
		preserve_file_names: workerConfig.build?.preserveFileNames,
		no_bundle: workerConfig.build?.bundle === false ? true : undefined,
		minify: workerConfig.build?.minify,
		keep_names: workerConfig.build?.keepNames,
		define: workerConfig.build?.define ?? {},
		alias: workerConfig.build?.alias,
		rules: workerConfig.build?.moduleRules ?? [],
		jsx_factory:
			workerConfig.build?.jsxFactory ?? defaultWranglerConfig.jsx_factory,
		jsx_fragment:
			workerConfig.build?.jsxFragment ?? defaultWranglerConfig.jsx_fragment,
		tsconfig: workerConfig.build?.tsconfig,
		build: workerConfig.build?.custom
			? {
					command: workerConfig.build.custom.command,
					cwd: workerConfig.build.custom.workingDirectory,
					watch_dir: workerConfig.build.custom.watch
						? Array.isArray(workerConfig.build.custom.watch)
							? workerConfig.build.custom.watch[0]
							: workerConfig.build.custom.watch
						: undefined,
				}
			: defaultWranglerConfig.build,

		// Misc
		send_metrics: workerConfig.sendMetrics,
		tail_consumers: workerConfig.tailConsumers,
		streaming_tail_consumers: workerConfig.streamingTailConsumers,
		containers: workerConfig.containers,
		// migrations are not exposed in WorkerConfig (deferred)
		migrations: [],
		unsafe: workerConfig.unsafe ?? {},
		assets: workerConfig.assets
			? ({ directory: workerConfig.assets } as Config["assets"])
			: undefined,
		python_modules: workerConfig.pythonModules
			? { exclude: workerConfig.pythonModules.exclude ?? ["**/*.pyc"] }
			: defaultWranglerConfig.python_modules,

		// Programmatic config doesn't use legacy_env
		legacy_env: true,
	};

	return { config, resolvedBindings: bindings };
}

/**
 * Extract the binding-related fields that deploy.ts reads directly from Config
 * (not via getBindings). Only vars, durable_objects, workflows, and queues.
 */
function extractDirectConfigBindings(
	bindings: Record<string, Binding>,
	queueConsumerTriggers: Array<Record<string, unknown>>
) {
	const vars: Config["vars"] = {};
	const durable_objects: Config["durable_objects"] = { bindings: [] };
	const workflows: Config["workflows"] = [];
	const producers: NonNullable<Config["queues"]["producers"]> = [];

	for (const [name, binding] of Object.entries(bindings)) {
		switch (binding.type) {
			case "plain_text":
				vars[name] = binding.value;
				break;
			case "json":
				vars[name] = binding.value;
				break;
			case "durable_object_namespace": {
				const { type: _, ...rest } = binding;
				durable_objects.bindings.push({ name, ...rest });
				break;
			}
			case "workflow": {
				const { type: _, ...rest } = binding;
				workflows.push({ binding: name, ...rest });
				break;
			}
			case "queue": {
				const { type: _, queue_name, ...rest } = binding;
				producers.push({
					binding: name,
					queue: queue_name,
					...rest,
				});
				break;
			}
			default:
				break;
		}
	}

	const consumers = queueConsumerTriggers.map((t) => {
		const { type: _, ...rest } = t;
		return rest as NonNullable<Config["queues"]["consumers"]>[number];
	});

	return {
		vars,
		durable_objects,
		workflows,
		queues: { producers, consumers },
	};
}
