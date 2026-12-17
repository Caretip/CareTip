(function () {
  try {
    var saved = localStorage.getItem("caretip-theme");
    var preference =
      saved === "light" || saved === "dark" || saved === "system" ? saved : "light";
    var resolved =
      preference === "system"
        ? window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
          ? "dark"
          : "light"
        : preference;
    document.documentElement.classList.toggle("dark", resolved === "dark");
    document.documentElement.style.colorScheme = resolved;
    // The canvas painted before any stylesheet follows this meta (index.html ships "light").
    var colorSchemeMeta = document.querySelector('meta[name="color-scheme"]');
    if (colorSchemeMeta) colorSchemeMeta.setAttribute("content", resolved);
    document.documentElement.dataset.theme = resolved;
  } catch {
    /* ignore */
  }
})();

/**
 * The boot loader's coin is visible from the first paint (index.html), with one exception: the Google
 * redirect return, where boot-locale.js swaps in the Google progress state and the CareTip mark must never
 * flash. This head script runs before the first paint, so it flags that page in time.
 */
(function () {
  try {
    if (location.pathname.split("?")[0] === "/auth/google/complete") {
      document.documentElement.setAttribute("data-boot-google-return", "");
    }
  } catch {
    /* ignore */
  }
})();

/**
 * The app's entry module failing to download (connection dropped, blocked file) can happen before
 * boot-locale.js runs, so the listener lives here, in the head. boot-locale.js turns the flag into the
 * boot screen's "could not load" state with a reload button.
 */
(function () {
  try {
    window.addEventListener(
      "error",
      function (event) {
        var target = event && event.target;
        if (!target || target.tagName !== "SCRIPT") return;
        if (target.type !== "module" || String(target.src || "").indexOf("/assets/") === -1) return;
        window.__caretipBootLoadFailed = true;
        if (typeof window.__caretipOnBootLoadFailed === "function") window.__caretipOnBootLoadFailed();
      },
      true,
    );
  } catch {
    /* ignore */
  }
})();

/**
 * Starts the language chunk, and landing styles on the home page, alongside the main bundle. This has
 * to be a head script placed before the main stylesheet: later scripts wait for that stylesheet.
 */
(function () {
  try {
    var meta = document.querySelector('meta[name="caretip-boot-assets"]');
    if (!meta) return;
    var assets = JSON.parse(meta.getAttribute("content") || "{}");
    // Main stylesheet, inserted from script so it does not block the first paint (the boot cover is
    // styled inline). It still applies on arrival; main.tsx waits for it before React mounts.
    if (assets.mainCss) {
      var mainCss = document.createElement("link");
      mainCss.rel = "stylesheet";
      mainCss.crossOrigin = "anonymous";
      mainCss.href = assets.mainCss;
      mainCss.setAttribute("data-caretip-main-css", "");
      mainCss.onload = mainCss.onerror = function () {
        mainCss.setAttribute("data-caretip-settled", "");
      };
      document.head.appendChild(mainCss);
    }
    var match = /[?&]lang=(de|en)\b/i.exec(location.search);
    var lang = match ? match[1].toLowerCase() : localStorage.getItem("caretip_i18n_language");
    var code = lang === "en" ? "en" : "de";
    // Core translations everywhere; the deferred sections (dashboards, legal pages) everywhere but the
    // homepage, which renders without them (src/i18n/localeSplit.ts).
    var hrefs = [assets[code]];
    if (location.pathname !== "/") hrefs.push(assets[code + "App"]);
    for (var i = 0; i < hrefs.length; i++) {
      if (!hrefs[i]) continue;
      var script = document.createElement("link");
      script.rel = "modulepreload";
      script.href = hrefs[i];
      // After the stylesheet: first paint needs that, and sharing the connection delayed it.
      script.fetchPriority = "low";
      document.head.appendChild(script);
    }
    if (location.pathname === "/" && assets.landingCss) {
      var style = document.createElement("link");
      style.rel = "preload";
      style.as = "style";
      style.href = assets.landingCss;
      document.head.appendChild(style);
    }
  } catch (e) {
    /* Only an optimisation: everything still loads on demand. */
  }
})();
