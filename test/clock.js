// Feste Testuhr: Jede Testdatei lädt sie als Erstes. Für die Tests ist es dann immer der 15.12.2026, 13 Uhr in Berlin,
// also vor allen Terminen in src/config.js. Ab dort läuft die Zeit normal weiter, Wartezeiten bleiben echt.
// Gilt nur im Testprozess, nicht für Server und Skripte, die ein Test als eigenen Prozess startet.
const RealDate = Date;
const offset = RealDate.parse('2026-12-15T12:00:00Z') - RealDate.now();
const now = () => RealDate.now() + offset;

globalThis.Date = new Proxy(RealDate, {
  construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [now()], newTarget),
  apply: () => new RealDate(now()).toString(),
  get: (target, key) => (key === 'now' ? now : Reflect.get(target, key)),
});
