const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const sources = ["vendor/tldts-7.4.8.umd.min.js", "tosUtils.js", "shadowDom.js", "content.js"].map(
  (filename) => new vm.Script(fs.readFileSync(path.join(__dirname, "..", filename), "utf8"), { filename })
);

// Minimal DOM for the overlay's IDs, buttons, and runtime-inserted controls.
class Element {
  #html = "";
  #events = new Map();
  #children = [];
  classList = new Set();
  dataset = {};
  style = {};

  constructor(tagName) {
    this.tagName = tagName.toUpperCase();
  }

  set innerHTML(value) {
    this.#html = value;
    this.#children = [...value.matchAll(/<(\w+)\b[^>]*\bid="([^"]+)"/g)].map(([, tag, id]) => {
      const element = new Element(tag);
      element.id = id;
      return element;
    });
  }

  get innerHTML() { return this.#html; }
  get isConnected() { return !!this.parentElement; }
  getElementById(id) { return this.#children.find((child) => child.id === id) || null; }
  getAttribute() { return null; }
  querySelectorAll(selector) {
    if (selector === "*") return this.#children;
    if (!selector.startsWith(".")) return [];
    return [
      ...this.#children.filter((child) => child.className?.split(" ").includes(selector.slice(1))),
      ...this.#children.flatMap((child) => child.querySelectorAll(selector))
    ];
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  addEventListener(type, handler) { this.#events.set(type, handler); }
  removeEventListener(type) { this.#events.delete(type); }
  dispatch(type, event) { this.#events.get(type)?.(event); }
  click() { this.dispatch("click", { target: this }); }
  appendChild(child) {
    this.#children.push(child);
    child.parentElement = this;
  }
  insertBefore(child) { this.appendChild(child); }
  remove() {
    const parent = this.parentElement;
    parent.#children = parent.#children.filter((child) => child !== this);
    this.parentElement = null;
  }
  attachShadow() {
    this.closedRoot = new Element("shadow");
    return this.closedRoot;
  }
}

function mountPage({ storage = {}, visibility = "visible", freeLookupDrops = 0 } = {}) {
  const timers = new Map();
  let currentTime = 0;
  let timerId = 0;
  const document = new Element("document");
  document.visibilityState = visibility;
  document.body = new Element("body");
  document.body.innerText = "Please review our terms of service.";
  document.documentElement = { innerHTML: "<p>Please review our terms of service.</p>" };
  document.getElementById = (id) => document.body.getElementById(id);
  document.createElement = (tag) => new Element(tag);

  const agreement = new Element("button");
  agreement.innerText = "I Accept";
  document.body.appendChild(agreement);
  let pageActions = 0;
  agreement.addEventListener("click", () => { pageActions++; });

  const window = { location: new URL("https://login.example.com/login") };
  window.top = window;
  const actions = [];
  const analysisReplies = [];
  const runtime = {
    id: "test-extension",
    lastError: null,
    onMessage: { addListener() {} },
    sendMessage(message, callback) {
      actions.push(message.action);
      if (message.action === "analyzeTos") {
        assert.ok(Number.isSafeInteger(message.deadline) && message.deadline > Date.now());
        analysisReplies.push(callback);
      } else if (message.action === "checkCache" && freeLookupDrops > 0) {
        freeLookupDrops--;
        runtime.lastError = { message: "The message port closed before a response was received." };
        try { callback(); } finally { runtime.lastError = null; }
      } else {
        callback({});
      }
    }
  };
  const context = vm.createContext({
    document, window, URL,
    console: { log() {}, warn() {} },
    HTMLFormElement: class extends Element {},
    MutationObserver: class { observe() {} },
    chrome: {
      runtime,
      storage: { local: {
        get(key, callback) { callback({ [key]: storage[key] }); },
        set(entries) { Object.assign(storage, entries); },
        remove(key) { delete storage[key]; }
      } }
    },
    setTimeout(callback, delay) {
      timers.set(++timerId, { callback, due: currentTime + delay });
      return timerId;
    },
    clearTimeout(id) { timers.delete(id); }
  });
  for (const source of sources) source.runInContext(context);

  return {
    actions, storage, analysisReplies,
    get pageActions() { return pageActions; },
    get overlay() { return document.getElementById("tos-guardian-overlay")?.closedRoot; },
    get summary() { return this.overlay?.getElementById("tg-summary").innerHTML; },
    advance(ms) {
      const end = currentTime + ms;
      for (;;) {
        const [next] = [...timers.entries()].filter(([, timer]) => timer.due <= end)
          .sort(([, left], [, right]) => left.due - right.due);
        if (!next) break;
        const [id, { due, callback }] = next;
        timers.delete(id);
        currentTime = due;
        callback();
      }
      currentTime = end;
    },
    clickAgreement() {
      let blocked = false;
      document.dispatch("click", {
        target: agreement,
        composedPath: () => [agreement, document.body],
        preventDefault() { blocked = true; },
        stopImmediatePropagation() {},
        stopPropagation() {}
      });
      if (!blocked) agreement.click();
      return blocked;
    },
    makeVisible() {
      document.visibilityState = "visible";
      document.dispatch("visibilitychange");
    },
    reply(index, result, error = null) {
      runtime.lastError = error;
      try { analysisReplies[index](result); } finally { runtime.lastError = null; }
    }
  };
}

function assertDismissibleWithoutRetry(page) {
  const footer = page.overlay.getElementById("tg-card-footer");
  assert.ok(footer.classList.has("tg-ready"));
  assert.ok(page.overlay.getElementById("tg-leave"));
  assert.equal(page.overlay.querySelector(".tg-retry-btn"), null);
  assert.doesNotMatch(page.overlay.innerHTML, /Try again/i);
}

test("a lost background reply sends once and safe dismissal allows a fresh agreement click", () => {
  const page = mountPage();
  assert.equal(page.clickAgreement(), true);
  assert.equal(page.analysisReplies.length, 1);
  page.reply(0, undefined, { message: "The message port closed before a response was received." });
  assert.match(page.summary, /did not receive an analysis result/);
  assertDismissibleWithoutRetry(page);

  page.advance(120000);
  assert.equal(page.clickAgreement(), true);
  assert.equal(page.analysisReplies.length, 1);
  page.overlay.getElementById("tg-leave").click();
  assert.equal(page.overlay, undefined);
  assert.equal(page.storage.tosPendingOverlay, undefined);
  assert.equal(page.pageActions, 0);
  assert.equal(page.actions.includes("acknowledge"), false);

  assert.equal(page.clickAgreement(), true);
  assert.equal(page.analysisReplies.length, 2);
  page.reply(1, { summary: "Completed agreement summary." });
  assert.match(page.summary, /Completed agreement summary/);
  assert.equal(page.pageActions, 0);
  page.overlay.getElementById("tg-proceed").click();
  page.advance(0);
  assert.equal(page.actions.filter((action) => action === "acknowledge").length, 1);
  assert.equal(page.pageActions, 1);
});

test("an empty reply settles the overlay with no retry", () => {
  const page = mountPage();
  page.clickAgreement();
  page.reply(0);
  assert.match(page.summary, /did not receive an analysis result/);
  assertDismissibleWithoutRetry(page);
  page.advance(120000);
  assert.equal(page.analysisReplies.length, 1);
});

test("the deadline settles the overlay and a late success cannot replace it", () => {
  const page = mountPage();
  page.clickAgreement();
  page.advance(45000);
  assert.match(page.summary, /still analyzing/);
  assert.equal(page.clickAgreement(), true);
  assert.equal(page.analysisReplies.length, 1);
  assert.equal(page.pageActions, 0);
  page.advance(75000);
  assert.match(page.summary, /did not receive an analysis in time/);
  assertDismissibleWithoutRetry(page);

  const timedOut = page.summary;
  page.reply(0, { summary: "Late completion." });
  assert.equal(page.summary, timedOut);
  assert.equal(page.analysisReplies.length, 1);
});

test("a pending navigation only shows a warning and free cache lookups can retry", () => {
  const previous = mountPage();
  previous.clickAgreement();
  assert.equal(previous.analysisReplies.length, 1);
  assert.ok(previous.storage.tosPendingOverlay);
  previous.reply(0, undefined, { message: "The message port closed before a response was received." });

  const destination = mountPage({ storage: previous.storage, visibility: "hidden", freeLookupDrops: 1 });
  destination.advance(350);
  assert.deepEqual(destination.actions, ["checkCache", "checkCache"]);
  assert.equal(destination.overlay, undefined);
  assert.ok(destination.storage.tosPendingOverlay);

  destination.makeVisible();
  assert.match(destination.summary, /Review the terms before agreeing/);
  assertDismissibleWithoutRetry(destination);
  assert.equal(destination.overlay.getElementById("tg-proceed"), null);
  destination.overlay.getElementById("tg-leave").click();
  destination.advance(120000);
  assert.deepEqual(destination.actions, ["checkCache", "checkCache"]);
  assert.equal(destination.overlay, undefined);
  assert.equal(destination.storage.tosPendingOverlay, undefined);
  assert.equal(destination.pageActions, 0);
});
