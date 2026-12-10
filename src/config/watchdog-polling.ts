/**
 * watchdog-polling.ts — the watchdog's timing grammar at the config/data
 * boundary: the polling period (seconds with at most millisecond precision,
 * 100 ms to a day, or `"off"` for no polling) and the stall threshold (the
 * same precision and cap, from 5 seconds). One schema per setting, for the
 * file-validation path and the store-mutation path, so both reject the same
 * values.
 */

import { z } from "zod";

/** The shortest period a sweep may run on: 100 milliseconds. */
export const MIN_WATCHDOG_POLLING_PERIOD_SECONDS = 0.1;

/** The longest: a day. */
export const MAX_WATCHDOG_POLLING_PERIOD_SECONDS = 86_400;

/**
 * The setting's value for no polling: a stored `"off"` arms no timer, so the
 * watchdog reads no pane at all. A value of its own rather than an absent one —
 * an unset key means the default period, not a disabled watchdog.
 */
export const WATCHDOG_POLLING_OFF = "off";

/** Seconds between sweeps, or the value that turns polling off. */
export type WatchdogPollingPeriod = number | typeof WATCHDOG_POLLING_OFF;

/** Whether a value is expressible in whole milliseconds, not a fraction of one. */
function isMillisecondPrecise(seconds: number): boolean {
  return Math.abs(seconds * 1_000 - Math.round(seconds * 1_000)) < 1e-6;
}

/** A polling period: seconds, 100 ms to a day, at most millisecond precision. */
export const PollingPeriodSecondsSchema = z
  .number()
  .finite()
  .min(MIN_WATCHDOG_POLLING_PERIOD_SECONDS)
  .max(MAX_WATCHDOG_POLLING_PERIOD_SECONDS)
  .refine(isMillisecondPrecise);

/** What configuration may hold: a polling period, or `"off"` for no polling. */
export const WatchdogPollingPeriodSchema = z.union([
  PollingPeriodSecondsSchema,
  z.literal(WATCHDOG_POLLING_OFF),
]);

/** Expected-clause for warnings and refusals naming the period itself. */
export const WATCHDOG_POLLING_PERIOD_EXPECTED = `a number of seconds from ${MIN_WATCHDOG_POLLING_PERIOD_SECONDS} to ${MAX_WATCHDOG_POLLING_PERIOD_SECONDS} with at most millisecond precision`;

/** Expected-clause for a configured period, where `"off"` is a value too. */
export const CONFIGURED_WATCHDOG_POLLING_PERIOD_EXPECTED = `${WATCHDOG_POLLING_PERIOD_EXPECTED}, or "${WATCHDOG_POLLING_OFF}" for no polling`;

/** True when the untrusted value is a storable period, or the off value. */
export function isWatchdogPollingPeriod(
  value: unknown,
): value is WatchdogPollingPeriod {
  return WatchdogPollingPeriodSchema.safeParse(value).success;
}

/**
 * The shortest stall threshold: 5 seconds. Below it a threshold would race the
 * sweeps meant to observe it, so a stall would be reported for a run a sweep
 * has barely looked at.
 */
export const MIN_STALL_THRESHOLD_SECONDS = 5;

/** The longest: a day, the same cap the polling period has. */
export const MAX_STALL_THRESHOLD_SECONDS = MAX_WATCHDOG_POLLING_PERIOD_SECONDS;

/** A stall threshold: seconds, 5 to a day, at most millisecond precision. */
export const StallThresholdSecondsSchema = z
  .number()
  .finite()
  .min(MIN_STALL_THRESHOLD_SECONDS)
  .max(MAX_STALL_THRESHOLD_SECONDS)
  .refine(isMillisecondPrecise);

/** Expected-clause for warnings and refusals naming the threshold. */
export const STALL_THRESHOLD_EXPECTED = `a number of seconds from ${MIN_STALL_THRESHOLD_SECONDS} to ${MAX_STALL_THRESHOLD_SECONDS} with at most millisecond precision`;
