// Included in app.js by vendor.mjs. Only overlapping saves need to wait for one another.
const pendingStatus = new Map();

function displayStatus(rows, status) {
    let globalDelta = 0, scopeDelta = 0;
    for (const row of rows) {
        const { item, button } = row;
        const next = status ?? row.saved;
        const previous = button.dataset.value;
        if (previous === next) continue;
        const delta = next === 'read' ? -1 : 1;
        if (!button.hasAttribute('data-hidden-globally')) globalDelta += delta;
        scopeDelta += delta;
        item.classList.replace(`item-status-${previous}`, `item-status-${next}`);
        setReadStatusButtonState(button, next);
    }
    for (const counter of document.querySelectorAll('.unread-counter, .scope-unread')) {
        const scoped = counter.classList.contains('scope-unread');
        const count = Number(counter.textContent) + (scoped ? scopeDelta : globalDelta);
        counter.textContent = count;
        const wrapper = counter.closest('.unread-counter-wrapper');
        if (wrapper) {
            wrapper.hidden = !count;
            const link = wrapper.closest('a');
            link.setAttribute('aria-label', `${link.dataset.unreadLabel} (${count})`);
        } else {
            document.title = document.title.replace(/\(\d+\)(?=\s*- Miniflux$)/, `(${count})`);
            const description = counter.closest('h1').nextElementSibling;
            if (description?.classList.contains('sr-only')) {
                description.textContent = description.textContent.replace(/\d+/, count);
            }
        }
    }
}

async function saveStatus(items, status) {
    const rows = items.map(item => {
        const button = item.querySelector('[data-toggle-status]');
        return pendingStatus.get(item) ?? { item, button, saved: button.dataset.value };
    });
    displayStatus(rows, status);
    // A failed earlier request must not overwrite a newer click, even during a page save.
    const previous = rows.map(row => row.request).filter(Boolean);
    const request = Promise.all(previous).then(async () => {
        try {
            const response = await sendPOSTRequest(document.body.dataset.entriesStatusUrl, {
                entry_ids: items.map(item => Number(item.dataset.id)), status,
            });
            if (!response.ok || !Number.isInteger(await response.json())) return false;
            for (const row of rows) row.saved = status;
            return true;
        } catch {
            return false;
        }
    });
    for (const row of rows) {
        row.request = request;
        pendingStatus.set(row.item, row);
    }
    const ok = await request;
    const latest = rows.filter(row => row.request === request);
    for (const row of latest) pendingStatus.delete(row.item);
    if (!ok && latest.length) {
        displayStatus(latest);
        showToastNotification('unread', 'Could not save reading status. Please try again.');
    }
    return ok && latest.length === rows.length;
}

async function toggleEntryStatus(item, toasting) {
    const button = item.querySelector('[data-toggle-status]');
    if (!button) return;
    const next = button.dataset.value === 'read' ? 'unread' : 'read';
    if (!await saveStatus([item], next)) return;
    if (toasting) showToastNotification(next, next === 'read' ? button.dataset.toastRead : button.dataset.toastUnread);
    if (!pendingStatus.size && isListView() && !getVisibleEntries().length) window.location.reload();
}

async function markPageAsReadAction() {
    const items = getVisibleEntries().filter(item => item.querySelector('[data-toggle-status]'));
    if (!items.length) return;
    const buttons = document.querySelectorAll('[data-action=markPageAsRead]');
    if (await saveStatus(items, 'read')) {
        if (buttons[0]?.dataset.showOnlyUnread) reloadPageAtTop();
        else goToPage('next', true);
    } else {
        for (const button of buttons) {
            button.parentNode.querySelector('.loading')?.remove();
            button.style.display = '';
        }
    }
}
