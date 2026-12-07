/**
 * indicator-mount.ts — the presence marker's shell-owned state: what is
 * mounted, on which ui, and which screens hold it down. Nothing here draws;
 * the marker and its overlays live in `ui/indicator.ts`.
 */

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { PresenceMarker } from "./ui/indicator.js";

export class IndicatorMount {
  private mounted: PresenceMarker | null = null;

  /** Only the newest claim may mount; a timer queued under an older one is stale. */
  private mountClaim = 0;

  private shownUi: ExtensionUIContext | null = null;

  private holds = 0;

  /** The host close in flight: every screen opening behind it waits for the same one. */
  pendingUnmount: Promise<void> | null = null;

  private eventsBound = false;

  get marker(): PresenceMarker | null {
    return this.mounted;
  }

  set marker(marker: PresenceMarker | null) {
    this.mounted = marker;
  }

  get ui(): ExtensionUIContext | null {
    return this.shownUi;
  }

  set ui(ui: ExtensionUIContext | null) {
    this.shownUi = ui;
  }

  claimMount(): number {
    this.mountClaim += 1;
    return this.mountClaim;
  }

  holdsMount(claim: number): boolean {
    return claim === this.mountClaim;
  }

  /** Counted: a second screen can open over a first, and only the last close frees the ui. */
  suspend(): number {
    this.holds += 1;
    return this.holds;
  }

  release(): boolean {
    if (this.holds === 0) return false;
    this.holds -= 1;
    return true;
  }

  get suspended(): boolean {
    return this.holds > 0;
  }

  /** A session can end with a screen still open, so its hold is dropped rather than released. */
  clearSuspension(): void {
    this.holds = 0;
    this.pendingUnmount = null;
  }

  claimEventsBinding(): boolean {
    if (this.eventsBound) return false;
    this.eventsBound = true;
    return true;
  }
}
