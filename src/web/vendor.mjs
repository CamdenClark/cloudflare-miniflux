// Rebuild with `node src/web/vendor.mjs /path/to/miniflux-v2` at tag 2.3.6
// (a5ff7e7430ac37b1586fc1497ce640cf74ac258c). Copyright The Miniflux Authors, Apache-2.0.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
const root = `${process.argv[2]}/internal/`;
function files(dir, encoding = 'utf8') {
  return Object.fromEntries(
    readdirSync(root + dir)
      .sort()
      .map((name) => [name, readFileSync(root + dir + '/' + name, encoding)]),
  );
}
function save(name, data) {
  writeFileSync(new URL(name + '.json', import.meta.url), JSON.stringify(data, null, 2) + '\n');
}
const templates = { ...files('template/templates/common'), ...files('template/templates/views') };
// Browser form POSTs must retain their Origin for the Worker's CSRF check.
templates['layout.html'] = templates['layout.html']
  .replace('content="no-referrer"', 'content="same-origin"')
  .replace('data-page="unread"', 'data-page="unread" data-unread-label="{{ t "menu.unread" }}"')
  .replace(/{{ if gt .countUnread 0 }}\s*<span class="unread-counter-wrapper"(.*)<\/span>\s*{{ end }}/,
    '<span class="unread-counter-wrapper" {{ if not .countUnread }}hidden{{ end }}$1</span>');
for (const file of ['entry.html', 'item_meta.html']) {
  templates[file] = templates[file].replace('data-toggle-status="true"',
    'data-toggle-status="true" {{ if .entry.HiddenGlobally }}data-hidden-globally{{ end }}');
}
for (const file of ['feed_entries.html', 'category_entries.html', 'tag_entries.html']) {
  templates[file] = templates[file].replace('({{ .total }})</span>',
    '({{ if .showOnlyUnreadEntries }}<span class="scope-unread">{{ .total }}</span>{{ else }}{{ .total }}{{ end }})</span>');
}
templates['about.html'] = templates['about.html']
  .replace(/<li><strong>{{ t "page.about.build_date"[\s\S]*?{{ end }}/, '<li>Cloudflare Workers / D1</li>')
  .replace('{{ if .user.IsAdmin }}', '{{ if .globalConfigOptions }}');
templates['edit_feed.html'] = templates['edit_feed.html'].replace(
  /<fieldset>\s*<legend>{{ t "form.feed.fieldset.integration"[\s\S]*?<\/fieldset>/,
  '',
);
templates['sessions.html'] = templates['sessions.html'].replace(/^.*(?:sessions.table.ip|\.IP }}).*$/gm, '');
// Limit the form to services implemented by the API.
templates['integrations.html'] = templates['integrations.html']
  .replace(/<details [\s\S]*?<\/details>/g, (block) =>
    /name="(fever|googlereader|webhook)_enabled"/.test(block) ? block : '',
  )
  .replace(/^.*form-webhook-secret.*$/gm, '');
delete templates['webauthn_rename.html'];
save(
  'templates',
  Object.fromEntries(Object.entries(templates).map(([key, text]) => [key.split('.')[0], text.split('\n')])),
);
const js = files('ui/static/js');
js['app.js'] = js['app.js'].replace('type: "module"', 'type: "module", scope: "/"');
// Keep the reader customizations editable outside the generated JSON bundle.
const status = readFileSync(new URL('status.js', import.meta.url), 'utf8');
js['app.js'] = js['app.js']
  .replace(/\/\*\*\n \* Mark all visible entries[\s\S]*?\n\}/, () => status)
  .replace(/\/\*\*\n \* (?:Toggle the entry status|Update the status of multiple entries|Update the unread counter)[\s\S]*?\n\}\n\n/g, '')
  .replace('return fetch(url, options);', `if (url === document.body.dataset.entriesStatusUrl) options.keepalive = true;
    return fetch(url, options);`)
  .replace(/if \(currentItem\.classList\.replace\("item-status-unread"[^]*?\n    \}/,
    'if (currentItem.classList.contains("item-status-unread")) toggleEntryStatus(currentItem);')
  .replace(/    const form = document.createElement\("form"\);\n    form.method = "post";\n    form.action = refreshAllFeedsUrl;/,
    `    submitPost(refreshAllFeedsUrl);
}

function submitPost(url) {
    const form = document.createElement("form");
    form.method = "post";
    form.action = url;`)
  .replace('            sendPOSTRequest(url).then((response) => {',
    `            if (url.endsWith('/mark-all-as-read') && !redirectURL) return submitPost(url);
            sendPOSTRequest(url).then((response) => {`);
save('assets', {
  css: files('ui/static/css'),
  icons: files('ui/static/bin', 'base64'),
  app: ['touch_handler', 'keyboard_handler', 'app'].map((name) => js[name + '.js']).join('\n'),
  worker: 'const OFFLINE_URL="/offline";\n' + js['service_worker.js'],
});
save(
  'translations',
  Object.fromEntries(
    Object.entries(files('locale/translations')).map(([name, json]) => [
      name.split('.')[0],
      JSON.parse(json),
    ]),
  ),
);
