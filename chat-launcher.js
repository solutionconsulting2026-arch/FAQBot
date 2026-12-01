/*
 * Chat launcher for FAQBot / BotNext.
 *
 * Usage (after <div id="chatwidget"></div>):
 *   <script src="chat-launcher.js" data-bot-script="FAQBot.js" data-open="click"></script>
 *
 *   data-bot-script  Bot bundle to load (default "FAQBot.js").
 *   data-react-src   Local React 19 bundle (default "assets/vendor/react-19.2.4.min.js"; jsDelivr is the fallback).
 *   data-open        "click" (default): bot loads, calls its API and opens when the chat icon is clicked.
 *                    "auto": bot loads and opens on page load.
 *
 * Any element with the attribute data-open-chat also opens the chat.
 */
(function () {
  var me = document.currentScript;
  var BOT_SCRIPT = (me && me.getAttribute("data-bot-script")) || "FAQBot.js";
  var OPEN_MODE = (me && me.getAttribute("data-open")) || "click";
  var REACT_CDN = "https://cdn.jsdelivr.net/npm/";
  var REACT_VERSION = "19.2.4";
  var REACT_LOCAL = (me && me.getAttribute("data-react-src")) || "assets/vendor/react-19.2.4.min.js";

  // ---- Fixes for values the bot bundle sets at the top of the file ----

  // window.BN_DS is set to the string '{}' but the bot writes properties onto it; keep it an object.
  var ds = {};
  Object.defineProperty(window, "BN_DS", {
    configurable: true,
    get: function () { return ds; },
    set: function (v) {
      if (typeof v === "string") { try { v = JSON.parse(v); } catch (e) { v = {}; } }
      ds = (v && typeof v === "object") ? v : {};
    }
  });

  // window.WidgetIcon = 'NA' gives a broken image; fall back to a chat icon.
  var CHAT_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M8 9h8M8 13h5"/></svg>';
  var DEFAULT_ICON = "data:image/svg+xml," + encodeURIComponent(CHAT_SVG);
  var icon = DEFAULT_ICON;
  Object.defineProperty(window, "WidgetIcon", {
    configurable: true,
    get: function () { return icon; },
    set: function (v) { icon = (v && v !== "NA") ? v : DEFAULT_ICON; }
  });

  // window.Title = 'NA' shows "NA" in the chat header; fall back to "Live Chat".
  var title = "Live Chat";
  Object.defineProperty(window, "Title", {
    configurable: true,
    get: function () { return title; },
    set: function (v) { title = (v && v !== "NA") ? v : "Live Chat"; }
  });

  // ---- Launcher ----

  var widget, launcher, toast, toastTimer, started = false;

  function showToast(msg) {
    toast.textContent = msg;
    toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toast.classList.remove("show"); }, 5000);
  }

  function mod(m) { return m && m.default && !m.createElement && !m.createRoot && !m.createPortal ? m.default : m; }

  // The bot hides its icon (class "dn") once the chat window is open.
  function isOpen() { return !!widget.querySelector(".dn") || (widget.children.length > 0 && !widget.querySelector(".chatIcon")); }

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = src;
      s.onload = resolve;
      s.onerror = reject;
      document.head.appendChild(s);
    });
  }

  function hasReact() { return !!(window.React && window.ReactDOM && window.ReactDOM.createRoot); }

  // React 19 globals: local copy first (works offline / behind firewalls), jsDelivr as fallback.
  function loadReact() {
    if (hasReact()) return Promise.resolve();
    return loadScript(REACT_LOCAL).then(function () {
      if (!hasReact()) throw new Error("local React missing");
    }).catch(loadReactFromCdn);
  }

  function loadReactFromCdn() {
    return Promise.all([
      import(REACT_CDN + "react@" + REACT_VERSION + "/+esm"),
      import(REACT_CDN + "react-dom@" + REACT_VERSION + "/+esm"),
      import(REACT_CDN + "react-dom@" + REACT_VERSION + "/client/+esm")
    ]).then(function (m) {
      window.React = mod(m[0]);
      window.ReactDOM = Object.assign({}, mod(m[1]), mod(m[2]));
    });
  }

  // Loading the bot mounts it; on mount it requests its token and configuration
  // and opens the chat window once the configuration is returned.
  function startBot() {
    if (started) {
      var ic = widget.querySelector(".chatIcon");
      if (ic) ic.click();
      return;
    }
    started = true;
    launcher.classList.add("loading");

    loadReact().then(function () {
      widget.classList.add("pending");
      var failTimer;
      var obs = new MutationObserver(function () {
        if (widget.querySelector(".chatIcon")) launcher.hidden = true;
        if (isOpen()) { widget.classList.remove("pending"); obs.disconnect(); clearTimeout(failTimer); }
      });
      obs.observe(widget, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });

      failTimer = setTimeout(function () {
        if (!isOpen()) {
          widget.classList.remove("pending");
          showToast("The chat assistant couldn't connect. Please try again shortly.");
        }
      }, 12000);

      var s = document.createElement("script");
      s.src = BOT_SCRIPT;
      s.onerror = function () {
        launcher.classList.remove("loading");
        started = false;
        showToast("Couldn't load the chat assistant.");
      };
      document.body.appendChild(s);
    }).catch(function () {
      launcher.classList.remove("loading");
      started = false;
      showToast("Couldn't load the chat assistant. Check your connection.");
    });
  }

  function init() {
    widget = document.getElementById("chatwidget");
    if (!widget) {
      widget = document.createElement("div");
      widget.id = "chatwidget";
      document.body.appendChild(widget);
    }

    launcher = document.createElement("button");
    launcher.type = "button";
    launcher.className = "bot-launcher";
    launcher.setAttribute("aria-label", "Chat with us");
    launcher.innerHTML = CHAT_SVG;
    document.body.appendChild(launcher);

    toast = document.createElement("div");
    toast.className = "bot-toast";
    toast.setAttribute("role", "status");
    document.body.appendChild(toast);

    launcher.addEventListener("click", startBot);
    document.addEventListener("click", function (e) {
      var t = e.target.closest && e.target.closest("[data-open-chat]");
      if (t) { e.preventDefault(); startBot(); }
    });

    if (OPEN_MODE === "auto") startBot();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
