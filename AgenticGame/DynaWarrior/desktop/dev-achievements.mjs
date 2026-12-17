// Entwicklerwerkzeug (nicht Teil des gepackten Spiels): gibt die Errungenschaften des Spiels
// als Markdown-Tabelle aus – zum Abgleich mit dem Steamworks-Partnerbereich und für
// docs/STEAM-INTEGRATION.md. Quelle sind src/game/legacy.ts, src/game/coopLegacy.ts, src/game/campaignLegacy.ts und die Sprachdateien, es wird
// also nichts doppelt gepflegt.
//
//   npm run steam:achievements            Tabelle auf der Konsole
//   npm run steam:achievements -- --json  dasselbe als JSON
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const server = await createServer({
  root,
  server: { middlewareMode: true, hmr: false, ws: false },
  appType: 'custom',
  logLevel: 'error',
  optimizeDeps: { noDiscovery: true },
});

try {
  const legacy = await server.ssrLoadModule('/src/game/legacy.ts');
  const i18n = await server.ssrLoadModule('/src/i18n/index.ts');
  const langs = i18n.LANGS.map((l) => l.code);
  // Koop-Vermerke stehen in einem eigenen Modul; bei Steam sind es Errungenschaften wie alle anderen.
  const coop = await server.ssrLoadModule('/src/game/coopLegacy.ts');
  // Ebenso die Vermerke der Kampagne.
  const campaign = await server.ssrLoadModule('/src/game/campaignLegacy.ts');
  const rows = [...legacy.ACHIEVEMENTS, ...coop.COOP_ACHIEVEMENTS, ...campaign.CAMPAIGN_ACHIEVEMENTS].map((a) => {
    const row = { id: a.id, hidden: a.hidden === true, points: a.points, text: {} };
    for (const lang of langs) {
      i18n.setLang(lang);
      row.text[lang] = { name: a.name, desc: a.desc };
    }
    return row;
  });
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(rows, null, 2));
  } else {
    const cell = (text) => String(text).replace(/<[^>]+>/g, '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
    const head = ['API-Name', 'Verborgen', ...langs.flatMap((l) => [`Name (${l})`, `Beschreibung (${l})`])];
    console.log(`| ${head.join(' | ')} |`);
    console.log(`| ${head.map(() => '---').join(' | ')} |`);
    for (const row of rows) {
      const cells = [`\`${row.id}\``, row.hidden ? 'ja' : 'nein', ...langs.flatMap((l) => [cell(row.text[l].name), cell(row.text[l].desc)])];
      console.log(`| ${cells.join(' | ')} |`);
    }
    console.error(`${rows.length} Errungenschaften, Sprachen: ${langs.join(', ')}`);
  }
} finally {
  await server.close();
}
