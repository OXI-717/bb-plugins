// Tests run in a Russian browser: most expectations are Russian texts.
// language.test.tsx covers the other browsers.
if (typeof navigator !== "undefined") {
  Object.defineProperty(navigator, "language", {
    configurable: true,
    value: "ru-RU",
  });
}
