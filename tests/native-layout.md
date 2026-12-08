# Native safe-area layout handoff

## Cause and native change

The previous `ContentView` extended its background beyond the safe area, but left
`CodexWebView` inside SwiftUI's container safe area. The webpage already declares
`viewport-fit=cover` and pads its header/composer with `env(safe-area-inset-*)`.
The native frame therefore reserved top/bottom space before page layout; any
nonzero CSS inset or automatic scroll inset could reserve that space again.

`CodexWebView` now uses `.ignoresSafeArea(.container, edges: .all)`. Its background
and frame can reach all device edges, including after rotation. Only container
insets are ignored: SwiftUI's keyboard safe area remains active. The scroll view
starts with zero content/indicator insets and disables automatic device inset
adjustment. There are no frame constants, keyboard observers, orientation locks,
home-indicator changes, or zoom restrictions.

The webpage owns device safe-area padding exactly once at each exposed edge.
Do not also pad the root shell with those same insets. The web owner should apply
left/right safe-area padding to interactive content in landscape; the existing
page currently references only top/bottom insets. Native layout adds no padding.

## Capability marker for the web owner

The updated host injects this main-frame capability before page scripts run:

```js
window.__codexNativeLayout = Object.freeze({
  version: 1,
  edgeToEdge: true,
  safeAreaOwner: 'web'
});
```

This describes the wrapper contract, not measured viewport dimensions. Native
code does not set CSS heights or install viewport/keyboard listeners; the parent
owns that work. The existing settings and notifications bridges are unchanged.

## Possible live-web fallback for the installed older host

The installed binary has the settings bridge but lacks the capability marker.
The parent can run this before first paint (for example, in the document head):

```js
const nativeHost = typeof window.webkit?.messageHandlers
  ?.codexHostSettings?.postMessage === 'function';
const legacyHost = nativeHost
  && window.__codexNativeLayout?.edgeToEdge !== true;
document.documentElement.classList.toggle('native-legacy-wrapper', legacyHost);
```

Route the page's existing `env()` uses through shared variables:

```css
:root {
  --safe-top: env(safe-area-inset-top, 0px);
  --safe-right: env(safe-area-inset-right, 0px);
  --safe-bottom: env(safe-area-inset-bottom, 0px);
  --safe-left: env(safe-area-inset-left, 0px);
}
:root.native-legacy-wrapper {
  --safe-top: 0px;
  --safe-right: 0px;
  --safe-bottom: 0px;
  --safe-left: 0px;
}

/* Replace the existing declarations, including the mobile header override. */
.topbar {
  padding: calc(10px + var(--safe-top))
    calc(12px + var(--safe-right)) 10px calc(12px + var(--safe-left));
}
@media (max-width: 767px) {
  .topbar {
    padding: calc(4px + var(--safe-top))
      calc(10px + var(--safe-right)) 4px calc(10px + var(--safe-left));
  }
}
.composer-dock {
  padding: 4px calc(12px + var(--safe-right))
    calc(12px + var(--safe-bottom)) calc(12px + var(--safe-left));
}
```

Use the same variables for the inspector header, sidebar, toast positioning,
and any other direct `env()` references; each exposed surface consumes its own
safe area once. Keep browser/Safari behavior on the default `env()` path. Do not
infer the wrapper from an iPhone model, fixed inset values, or a comparison of
`screen.height` and `innerHeight`: rotation, keyboard, zoom, and window sizing
make those comparisons ambiguous. This bridge-without-marker fallback targets
the known older Codex host, not arbitrary WKWebViews.

Removing duplicate CSS padding may reclaim space *inside* the old native frame.
CSS cannot move or enlarge that frame behind the status/home-indicator regions.
This local Swift change has no effect on the installed app until a future native
rebuild and reinstall/update. No build, push, commit, or app/server launch was
performed for this change. The fallback above is a proposal for the parent; it
has not been applied to `static/index.html` here.

## Verification and future device checks

Reviewed the Swift changes against the existing iOS 15 deployment target and
Swift 5.9 setting. The modifier, scroll view properties, and document-start user
script APIs are available at that target. No Xcode, simulator, compiler, test
runner, or device process was started; native runtime behavior remains untested.

When a future build is authorized, check on iPhone 14 Pro Max:

- Portrait and both landscape orientations: the webview/background fill the
  window; header and composer content clear the cutout and home indicator once.
- Focus a multiline composer, type, scroll, dismiss interactively, then rotate
  with the keyboard open. The composer must stay reachable and recover its
  bottom safe-area spacing after dismissal.
- The parent's viewport handling should use the current visible viewport and
  avoid subtracting keyboard height a second time after native resizing. Treat
  pinch zoom separately from keyboard changes; preserve user zoom.
- Reload and reconnect: the capability exists before page scripts, and the
  settings/notification bridges continue to work. The installed older host
  should take the fallback path; Safari should retain normal CSS safe areas.
