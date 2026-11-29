// ES module — no globals on window.
// Served at _content/BlazorBlaze.Server/video-surface.js
//
// All native-host traffic goes through video-surface-bridge.js — the single
// postMessage chokepoint (FR-10, NFR-5). Do NOT call
// window.webkit.messageHandlers.native.postMessage from this file.
//
// After the EventAggregator session GUID has been delivered (one-shot bootstrap
// via video-surface-bridge.js), every subsequent message from .NET to native
// flows through the EventAggregator WebSocket as a [ProtoContract] event.
// This adapter therefore performs ZERO native posts; it only watches DOM rect
// changes and forwards them back to .NET via the supplied DotNetObjectReference.

import { send as bridgeSend, sendSessionBootstrap } from "./video-surface-bridge.js";

const _activeAdapters = new Set();

// The page is see-through ONLY while a native video view is on it (bug 590): the native player composites the video
// BENEATH the transparent web view, so a page without video must paint its own background. The one place that says
// "a video is here" is this adapter: html.np-video exists exactly while at least one adapter is alive
// (native-player.css makes the body transparent under it). A class, not :has(), because :has() is unsupported in the
// kiosk WebKitGTK.
const VIDEO_CLASS = "np-video";
function syncVideoClass() {
    document.documentElement.classList.toggle(VIDEO_CLASS, _activeAdapters.size > 0);
}

// Bug 591: Blazor enhanced navigation writes the server's <html class> back over the live one (DomSync), which drops
// np-video. An adapter whose VideoSurface survives that navigation is not re-created, so nothing would add the class
// again and the page would paint opaque over the still-running video. Re-sync on every change of the html class;
// the re-sync is skipped when the class is already right, so this does not loop.
new MutationObserver(() => {
    if (document.documentElement.classList.contains(VIDEO_CLASS) !== (_activeAdapters.size > 0)) syncVideoClass();
}).observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });

// After the last observed change, keep re-measuring for this many animation frames before going
// idle. The fullscreen-exit reflow settles over several frames, and on WebKitGTK (the kiosk
// webview) the ResizeObserver/MutationObserver callbacks during that heavy relayout are
// unreliable — the final settle is intermittently dropped, freezing the tracked rect at a
// mid-settle size, so the native player composites the video too small. Polling until the rect
// holds steady for SETTLE_FRAMES frames converges on the true final rect regardless of whether
// the observer fired for it. ~12 frames ≈ 200ms; cheap (early-outs once stable).
const SETTLE_FRAMES = 12;

/**
 * Posts a message to the native WebKitGTK host via the bridge.
 * Retained as a named export for low-level C# interop callers; adapter
 * instances must NOT use it.
 * @param {object} message - The message to send.
 */
export function postNativeMessage(message) {
    bridgeSend(message);
}

/**
 * One-shot bootstrap GUID delivery. Exposed to C# interop so the forwarder
 * can hand off the session GUID exactly once per circuit start.
 * @param {string} guid
 */
export function postSessionBootstrap(guid) {
    sendSessionBootstrap(guid);
}

class NativePlayerAdapter {
    #element;
    #playerId;
    #dotnetRef;
    #resizeObserver;
    #mutationObserver;
    #rafPending = false;
    #stableFrames = 0;
    #lastRect = { x: 0, y: 0, width: 0, height: 0 };
    #disposed = false;

    constructor(element, playerId, dotnetRef) {
        this.#element = element;
        this.#playerId = playerId;
        this.#dotnetRef = dotnetRef;
        this.#lastRect = this.#computeRect();
        this.#startPositionTracking();

        // Delayed retries for layout settling.
        setTimeout(() => this.#checkPosition(), 100);
        setTimeout(() => this.#checkPosition(), 500);
    }

    getRect() {
        return this.#lastRect;
    }

    dispose() {
        if (this.#disposed) return;
        this.#disposed = true;
        this.#stopPositionTracking();
        this.#dotnetRef = null;
        _activeAdapters.delete(this);
        syncVideoClass();
    }

    #startPositionTracking() {
        this.#resizeObserver = new ResizeObserver(() => this.#schedulePositionUpdate());
        this.#resizeObserver.observe(this.#element);

        this.#mutationObserver = new MutationObserver(() => this.#schedulePositionUpdate());
        this.#mutationObserver.observe(document.body, {
            subtree: true,
            attributes: true,
            attributeFilter: ["style", "class"]
        });

        this._onResize = () => this.#schedulePositionUpdate();
        this._onScroll = () => this.#schedulePositionUpdate();

        window.addEventListener("resize", this._onResize);
        window.addEventListener("scroll", this._onScroll, true);
    }

    #stopPositionTracking() {
        if (this.#resizeObserver) {
            this.#resizeObserver.disconnect();
            this.#resizeObserver = null;
        }
        if (this.#mutationObserver) {
            this.#mutationObserver.disconnect();
            this.#mutationObserver = null;
        }
        if (this._onResize) {
            window.removeEventListener("resize", this._onResize);
            this._onResize = null;
        }
        if (this._onScroll) {
            window.removeEventListener("scroll", this._onScroll, true);
            this._onScroll = null;
        }
    }

    #schedulePositionUpdate() {
        if (this.#disposed) return;
        // A fresh observer event means layout is (re)settling — restart the convergence window
        // so we keep watching past this change until the rect holds steady.
        this.#stableFrames = 0;
        this.#ensureRaf();
    }

    #ensureRaf() {
        if (this.#rafPending || this.#disposed) return;
        this.#rafPending = true;
        requestAnimationFrame(() => {
            this.#rafPending = false;
            if (this.#disposed) return;
            const changed = this.#checkPosition();
            this.#stableFrames = changed ? 0 : this.#stableFrames + 1;
            if (this.#stableFrames < SETTLE_FRAMES) this.#ensureRaf();
        });
    }

    // Returns true when the rect changed and an update was dispatched.
    #checkPosition() {
        if (this.#disposed) return false;

        const rect = this.#computeRect();
        if (rect.x === this.#lastRect.x &&
            rect.y === this.#lastRect.y &&
            rect.width === this.#lastRect.width &&
            rect.height === this.#lastRect.height) {
            return false;
        }

        this.#lastRect = rect;
        const ref = this.#dotnetRef;
        if (!ref) return false;
        try {
            ref.invokeMethodAsync("OnRectChanged", rect.x, rect.y, rect.width, rect.height);
        } catch (e) {
            console.warn('[video-surface] OnRectChanged invocation failed:', e);
        }
        return true;
    }

    #computeRect() {
        const r = this.#element.getBoundingClientRect();
        return {
            x: Math.round(r.x),
            y: Math.round(r.y),
            width: Math.round(r.width),
            height: Math.round(r.height)
        };
    }
}

window.addEventListener("beforeunload", () => {
    for (const adapter of _activeAdapters) {
        adapter.dispose();
    }
});

/**
 * Creates a native player adapter for the given element. The adapter only
 * watches rect changes; all native traffic flows through the EventAggregator.
 * @param {HTMLElement} element - The placeholder element.
 * @param {string} playerId - The unique player ID.
 * @param {object} dotnetRef - DotNetObjectReference to the owning .NET component (must expose OnRectChanged).
 * @returns {NativePlayerAdapter|null} The adapter instance, or null when the element is not in the DOM.
 */
export function createAdapter(element, playerId, dotnetRef) {
    // Bug 075: Blazor hands over null for an element reference that is no longer on the page (STATION STOP
    // swapped the run screen before OnAfterRenderAsync ran). Measuring it threw, and the uncaught error killed
    // the circuit. No element, no adapter: VideoSurface retries on its next render. A detached element gets no
    // adapter either; it would track a rect that is never shown. Once created, #element is never reassigned,
    // so #computeRect only ever measures a non-null element (a later detached one measures as 0x0, no throw).
    if (!element || !element.isConnected) {
        return null;
    }
    const adapter = new NativePlayerAdapter(element, playerId, dotnetRef);
    _activeAdapters.add(adapter);
    syncVideoClass();
    return adapter;
}
