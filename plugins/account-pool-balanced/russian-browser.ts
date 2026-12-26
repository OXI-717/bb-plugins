// Tests run in a Russian browser: most expectations of the panels are Russian
// texts. language.test.tsx covers the other browsers.
if (typeof navigator !== 'undefined') {
  Object.defineProperty(navigator, 'language', {configurable: true, enumerable: true, value: 'ru-RU'});
}
