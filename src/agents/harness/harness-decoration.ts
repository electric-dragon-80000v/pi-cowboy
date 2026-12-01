/**
 * harness-decoration.ts — one harness with another's behaviour layered over it.
 *
 * The derivation vocabulary lives here too, beside the composition that reads
 * it: what a variant declares, and how that declaration is laid over its base.
 */

import type { AgentMultiplexerKind, DeliverOutcome } from "../agent-host.js";
import type {
  AnyHarnessId,
  Harness,
  HarnessAvailability,
  HarnessConfigCodec,
  HarnessLaunch,
  HarnessListModelsRequest,
  HarnessPrepareRequest,
  HarnessPostStartRequest,
  HarnessSteer,
  HarnessSteerRequest,
  HarnessStop,
  HarnessStopRequest,
  HarnessTeardownRequest,
  ModelList,
} from "../harness.js";

/** Resolve the harness underneath, when it is asked, not when it is composed. */
type Base = () => Harness;

/**
 * What a derived harness prepares before its base brings the pane into the
 * launch state. Same request the base is handed, at the same address.
 */
export type HarnessPrepareHook = (
  request: HarnessPrepareRequest<HarnessLaunch, unknown>,
) => Promise<void>;

/** What a derived harness runs after the base accepts the launch. */
export type HarnessPostStartHook = (
  request: HarnessPostStartRequest<HarnessLaunch, unknown>,
) => Promise<void>;

/** What a derived harness undoes before its base's teardown. */
export type HarnessTeardownHook = (
  request: HarnessTeardownRequest,
) => Promise<void>;

/**
 * One process-side member's replacement, handed the base's own member as
 * `next`: a derivation reaches the harness underneath by calling it, and leaves
 * it unreached by answering alone.
 */
export type HarnessSteerOverride = (
  request: HarnessSteerRequest,
  next: HarnessSteer,
) => Promise<DeliverOutcome>;

export type HarnessStopOverride = (
  request: HarnessStopRequest,
  next: HarnessStop,
) => Promise<void>;

export type HarnessBuildArgsOverride = (
  launch: HarnessLaunch,
  next: (launch: HarnessLaunch) => string[],
) => string[];

export type HarnessListModelsOverride = (
  request: HarnessListModelsRequest,
  next: (request: HarnessListModelsRequest) => Promise<ModelList>,
) => Promise<ModelList>;

/**
 * One variant of an existing harness: the identity the registry keys it by, and
 * what it layers over that base.
 *
 * Identity and behaviour are one declaration, not two: `id`, `displayName` and
 * `base` name the variant, and every other member replaces or surrounds the
 * base's own. A member left out stays the base's, so a variant is never a
 * second implementation of the harness — it is the base plus what it declares.
 *
 * The host-side hooks compose in the order the lifecycle runs (prepare before
 * the base's, postStart after it, teardown before it), and a name the base
 * inherits is one this declaration's `env` replaces rather than merges below.
 *
 * The process-side members are replacements, not additions: `steer`, `stop`,
 * `buildArgs` and `listModels` are handed the base's own member as `next`, so a
 * derivation that only observes a request delegates unchanged
 * (`(request, next) => next(request)`) and one that must answer differently
 * leaves the base unreached. `config` and `agentMultiplexerKind` are read as
 * values: declared, they are this variant's, otherwise the base's.
 *
 * `readHandoverRecords` is deliberately not here. A variant's own reader would
 * reach the export without the record guard the registry wraps a base's with, so
 * the capability stays the base's until that guard travels with it. Its id is
 * its own everywhere (config section, model and thinking defaults, concurrency
 * pools, `harness_type`), so no layer above the registry needs to know it was
 * derived.
 */
export interface HarnessDerivation {
  /** The variant's own id: not a built-in, not already registered, not the base. */
  readonly id: AnyHarnessId;
  /** The label its settings rows and spawn lists show. */
  readonly displayName: string;
  /** The harness this variant delegates to: a built-in, a plugin's, or another variant. */
  readonly base: AnyHarnessId;
  /**
   * Variables this variant's launches carry as defaults, read per launch. A
   * configured value of the same name wins; a reserved name is carried.
   */
  readonly env?: () => Readonly<Record<string, string>>;
  /** Names this variant reserves besides the base's and the universal set. */
  readonly reservedEnvVars?: () => readonly string[];
  /** This variant's own condition, composed with the base's: both must hold. */
  readonly availability?: () => HarnessAvailability;
  /** Prepare the host before the base prepares the pane. */
  readonly prepare?: HarnessPrepareHook;
  /** Run after the base has accepted the launch. */
  readonly postStart?: HarnessPostStartHook;
  /** Undo this variant's own state, before the base's teardown. */
  readonly teardown?: HarnessTeardownHook;
  /** Deliver a steering message instead of, or through, the base's own route. */
  readonly steer?: HarnessSteerOverride;
  /** Ask the run to exit instead of, or through, the base's own key sequence. */
  readonly stop?: HarnessStopOverride;
  /** Build the argv instead of, or on top of, the base's own. */
  readonly buildArgs?: HarnessBuildArgsOverride;
  /** Answer the model listing instead of, or through, the base's own. */
  readonly listModels?: HarnessListModelsOverride;
  /** This variant's configuration codec, in place of the base's. */
  readonly config?: HarnessConfigCodec<unknown>;
  /** The agent kind these launches carry, in place of the base's. */
  readonly agentMultiplexerKind?: AgentMultiplexerKind;
}

/** What a derivation declares once its identity is dropped: one harness's behaviour. */
export type HarnessLayer = Omit<
  HarnessDerivation,
  "id" | "displayName" | "base"
>;

/**
 * The harness `layer` describes, over `base`.
 *
 * The base may be a resolver because the registry answers a derivation's base
 * when a launch asks, not when the variant registered: a base that registers
 * later, or a chain that never resolves, is answered as it stands at the call.
 *
 * Hooks compose in the order the lifecycle runs — the layer prepares, then
 * the base; the base starts, then the layer; the layer tears down, then the
 * base. The process-side members are overrides: each is handed the base's own
 * member as `next`, so a layer answers for the harness only where it declares
 * one and reaches the base wherever it does not.
 */
export function decorateHarness(
  base: Harness | Base,
  layer: HarnessLayer,
): Harness {
  const of: Base = typeof base === "function" ? base : () => base;
  return {
    // Capabilities are read when asked, for the same reason the base is.
    get config() {
      return layer.config ?? of().config;
    },
    get agentMultiplexerKind() {
      return layer.agentMultiplexerKind ?? of().agentMultiplexerKind;
    },
    get readHandoverRecords() {
      return of().readHandoverRecords;
    },
    get readEnv() {
      return of().readEnv;
    },
    defaultEnv: layer.env,
    reservedEnvVars: () => [
      ...(of().reservedEnvVars?.() ?? []),
      ...(layer.reservedEnvVars?.() ?? []),
    ],
    inheritedEnv: () => {
      const inherited = of().inheritedEnv?.() ?? {};
      const declared = layer.env?.() ?? {};
      // A name the base's launch inherits is one its child and the export read
      // the same way (codex's home, pi's store). A layer that declares a value
      // for it is the harness that will actually run, so its value wins there;
      // every other declared name stays a default, under configuration.
      const overrides = Object.fromEntries(
        Object.entries(declared).filter(([name]) => name in inherited),
      );
      return { ...inherited, ...overrides };
    },
    availability: () => {
      const answer = of().availability();
      if (answer.status === "unavailable") return answer;
      return layer.availability?.() ?? { status: "available" as const };
    },
    prepare: async (request) => {
      await layer.prepare?.(request);
      await of().prepare(request);
    },
    postStart: async (request) => {
      await of().postStart?.(request);
      await layer.postStart?.(request);
    },
    stop: (request) => {
      const next = (ask: typeof request) => of().stop(ask);
      return layer.stop?.(request, next) ?? next(request);
    },
    buildArgs: (launch) => {
      const next = (ask: typeof launch) => of().buildArgs(ask);
      return layer.buildArgs?.(launch, next) ?? next(launch);
    },
    teardown: async (request) => {
      await layer.teardown?.(request);
      await of().teardown(request);
    },
    steer: (request) => {
      const next = (ask: typeof request) => of().steer(ask);
      return layer.steer?.(request, next) ?? next(request);
    },
    listModels: (request) => {
      const next = (ask: typeof request) => of().listModels(ask);
      return layer.listModels?.(request, next) ?? next(request);
    },
  };
}
