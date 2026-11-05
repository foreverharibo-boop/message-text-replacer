const EXTENSION_ID = 'message-text-replacer';
const BUTTON_CLASS = `${EXTENSION_ID}__button`;
const OVERLAY_CLASS = `${EXTENSION_ID}__overlay`;

let initialized = false;
let eventsAttached = false;
let observer = null;
let refreshTimer = null;

function getContext() {
    return globalThis.SillyTavern?.getContext?.() ?? null;
}

function notify(type, message) {
    const toast = globalThis.toastr?.[type];
    if (typeof toast === 'function') {
        toast(message);
    }
}

function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Replaces every literal match. The i flag makes English matching
 * case-insensitive, while the u flag keeps Unicode text safe.
 */
function replaceAllLiteral(source, search, replacement) {
    if (!search) {
        return source;
    }

    const pattern = new RegExp(escapeRegExp(search), 'giu');
    return source.replace(pattern, () => replacement);
}

function nonEmptyString(value) {
    return typeof value === 'string' && value.length > 0 ? value : null;
}

function getCurrentSwipeExtra(message) {
    if (!Array.isArray(message?.swipe_info)) {
        return null;
    }

    const swipeId = Number(message.swipe_id);
    if (!Number.isInteger(swipeId) || swipeId < 0) {
        return null;
    }

    return message.swipe_info[swipeId]?.extra ?? null;
}

/**
 * SillyTavern's translation layer stores the shown translation in
 * extra.display_text. Prefer the current swipe's translation, then the
 * message-level translation, and finally the untouched message text.
 */
function getMessageSource(message) {
    const swipeExtra = getCurrentSwipeExtra(message);
    const translated =
        nonEmptyString(swipeExtra?.display_text) ??
        nonEmptyString(message?.extra?.display_text);

    if (translated !== null) {
        return { text: translated, kind: '번역본' };
    }

    return { text: String(message?.mes ?? ''), kind: '원문' };
}

function scheduleButtonsRefresh(delay = 0) {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(addButtonsToRenderedMessages, delay);
}

function getButtonMessageId(button) {
    const value = button?.dataset?.mesid ?? button?.closest?.('.mes[mesid]')?.getAttribute('mesid') ?? '';
    const messageId = Number.parseInt(value, 10);
    return Number.isInteger(messageId) && messageId >= 0 ? messageId : null;
}

function makeActionButton(messageId = null) {
    const button = document.createElement('div');
    // Match native message actions so the icon uses their font metrics and baseline.
    button.className = `mes_button interactable fa-solid fa-right-left ${BUTTON_CLASS}`;
    if (Number.isInteger(messageId)) {
        button.dataset.mesid = String(messageId);
    }
    button.title = '메시지 치환하기';
    button.setAttribute('aria-label', '메시지 치환하기');
    button.setAttribute('role', 'button');
    button.tabIndex = 0;

    // SillyTavern also listens to clicks inside the message action bar and may
    // close/rebuild it before a document-level delegated handler runs.
    // Bind directly to the button and stop the pointer event at its source.
    button.addEventListener('pointerdown', event => {
        event.stopPropagation();
    });
    button.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        const resolvedMessageId = getButtonMessageId(button);
        if (resolvedMessageId !== null) {
            openReplacer(resolvedMessageId);
        }
    });

    return button;
}

function addButtonToMessage(messageElement) {
    if (!(messageElement instanceof HTMLElement)) {
        return;
    }

    const messageId = Number.parseInt(messageElement.getAttribute('mesid') ?? '', 10);
    if (!Number.isInteger(messageId) || messageId < 0) {
        return;
    }

    const extraContainers = [...messageElement.querySelectorAll('.extraMesButtons')];
    const containers = extraContainers.length > 0
        ? extraContainers
        : [...messageElement.querySelectorAll('.mes_buttons')];

    containers.forEach(container => {
        if (!container.querySelector(`.${BUTTON_CLASS}`)) {
            container.insertBefore(makeActionButton(messageId), container.firstChild);
        }
    });
}

function addButtonToMessageTemplate() {
    document.querySelectorAll('#message_template .extraMesButtons').forEach(container => {
        if (!container.querySelector(`.${BUTTON_CLASS}`)) {
            container.insertBefore(makeActionButton(), container.firstChild);
        }
    });
}

function addButtonsToRenderedMessages() {
    addButtonToMessageTemplate();
    document.querySelectorAll('#chat .mes[mesid], .mes[mesid]').forEach(addButtonToMessage);
}

function createTextarea(className, value, readOnly = false) {
    const textarea = document.createElement('textarea');
    textarea.className = `text_pole ${className}`;
    textarea.value = value;
    textarea.readOnly = readOnly;
    textarea.spellcheck = false;
    return textarea;
}

function closePopup(overlay) {
    if (!overlay?.isConnected) {
        return;
    }

    document.removeEventListener('keydown', overlay.__escapeHandler, true);
    overlay.remove();
}

async function copyText(text) {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        const fallback = document.createElement('textarea');
        fallback.value = text;
        fallback.style.position = 'fixed';
        fallback.style.opacity = '0';
        fallback.style.pointerEvents = 'none';
        document.body.appendChild(fallback);
        fallback.focus();
        fallback.select();

        try {
            return document.execCommand('copy');
        } finally {
            fallback.remove();
        }
    }
}

function openReplacer(messageId) {
    const context = getContext();
    const message = context?.chat?.[messageId];
    if (!message) {
        notify('error', '메시지를 불러오지 못했습니다.');
        return;
    }

    document.querySelectorAll(`.${OVERLAY_CLASS}`).forEach(element => closePopup(element));

    const source = getMessageSource(message);
    const overlay = document.createElement('div');
    overlay.className = OVERLAY_CLASS;
    overlay.innerHTML = `
        <section class="${EXTENSION_ID}__dialog" role="dialog" aria-modal="true" aria-labelledby="${EXTENSION_ID}__title">
            <header class="${EXTENSION_ID}__header">
                <h3 id="${EXTENSION_ID}__title">메시지 치환기</h3>
                <button type="button" class="menu_button ${EXTENSION_ID}__close" aria-label="닫기" title="닫기">
                    <i class="fa-solid fa-xmark" aria-hidden="true"></i>
                </button>
            </header>
            <div class="${EXTENSION_ID}__body"></div>
            <footer class="${EXTENSION_ID}__footer">
                <button type="button" class="menu_button ${EXTENSION_ID}__dismiss">닫기</button>
                <button type="button" class="menu_button menu_button_icon ${EXTENSION_ID}__copy">
                    <i class="fa-solid fa-copy" aria-hidden="true"></i>
                    결과 복사
                </button>
            </footer>
        </section>
    `;

    const body = overlay.querySelector(`.${EXTENSION_ID}__body`);
    const sourceArea = createTextarea(`${EXTENSION_ID}__source`, source.text, true);
    const resultArea = createTextarea(`${EXTENSION_ID}__result`, source.text, false);
    resultArea.placeholder = '치환 결과가 여기에 표시됩니다.';

    const sourceField = document.createElement('div');
    sourceField.className = `${EXTENSION_ID}__field ${EXTENSION_ID}__source-field`;

    const sourceHeading = document.createElement('div');
    sourceHeading.className = `${EXTENSION_ID}__section-heading`;

    const sourceLabel = document.createElement('span');
    sourceLabel.className = `${EXTENSION_ID}__label`;
    sourceLabel.textContent = `불러온 ${source.kind}`;

    const sourceToggle = document.createElement('button');
    sourceToggle.type = 'button';
    sourceToggle.className = `menu_button menu_button_icon ${EXTENSION_ID}__source-toggle`;
    sourceToggle.setAttribute('aria-expanded', 'false');
    sourceToggle.innerHTML = '<i class="fa-solid fa-chevron-down" aria-hidden="true"></i><span>펼치기</span>';
    sourceToggle.addEventListener('click', () => {
        const expanded = sourceField.classList.toggle(`${EXTENSION_ID}__source-field--expanded`);
        sourceToggle.setAttribute('aria-expanded', String(expanded));
        sourceToggle.innerHTML = expanded
            ? '<i class="fa-solid fa-chevron-up" aria-hidden="true"></i><span>접기</span>'
            : '<i class="fa-solid fa-chevron-down" aria-hidden="true"></i><span>펼치기</span>';
    });

    sourceHeading.append(sourceLabel, sourceToggle);
    sourceField.append(sourceHeading, sourceArea);

    const resultField = document.createElement('div');
    resultField.className = `${EXTENSION_ID}__field ${EXTENSION_ID}__result-field`;

    const resultHeading = document.createElement('div');
    resultHeading.className = `${EXTENSION_ID}__result-heading`;

    const resultLabel = document.createElement('span');
    resultLabel.className = `${EXTENSION_ID}__label`;
    resultLabel.textContent = '결과 · 직접 수정 가능';

    const expandButton = document.createElement('button');
    expandButton.type = 'button';
    expandButton.className = `menu_button ${EXTENSION_ID}__expand`;
    expandButton.setAttribute('aria-pressed', 'false');
    expandButton.setAttribute('aria-label', '결과 크게 보기');
    expandButton.title = '결과 크게 보기';
    expandButton.innerHTML = '<i class="fa-solid fa-expand" aria-hidden="true"></i>';

    resultHeading.append(resultLabel, expandButton);
    resultField.append(resultHeading, resultArea);

    const replacementList = document.createElement('div');
    replacementList.className = `${EXTENSION_ID}__replacement-list`;

    const replacementSection = document.createElement('div');
    replacementSection.className = `${EXTENSION_ID}__field ${EXTENSION_ID}__replacement-section`;

    const replacementHeading = document.createElement('div');
    replacementHeading.className = `${EXTENSION_ID}__section-heading`;

    const replacementLabel = document.createElement('span');
    replacementLabel.className = `${EXTENSION_ID}__label`;
    replacementLabel.textContent = '치환 목록';

    let runReplacement;

    const updateReplacementRows = () => {
        const rows = [...replacementList.querySelectorAll(`.${EXTENSION_ID}__replacement-row`)];
        rows.forEach((row, index) => {
            row.classList.toggle(`${EXTENSION_ID}__replacement-row--single`, rows.length === 1);
            row.querySelector(`.${EXTENSION_ID}__row-number`).textContent = String(index + 1);
            row.querySelector(`.${EXTENSION_ID}__remove-pair`).hidden = rows.length === 1;
        });
    };

    const createReplacementRow = () => {
        const row = document.createElement('div');
        row.className = `${EXTENSION_ID}__replacement-row`;

        const rowNumber = document.createElement('span');
        rowNumber.className = `${EXTENSION_ID}__row-number`;

        const searchInput = document.createElement('input');
        searchInput.type = 'text';
        searchInput.className = `text_pole ${EXTENSION_ID}__search`;
        searchInput.placeholder = '찾을 단어';
        searchInput.autocomplete = 'off';

        const arrow = document.createElement('span');
        arrow.className = `${EXTENSION_ID}__pair-arrow`;
        arrow.innerHTML = '<i class="fa-solid fa-arrow-right" aria-hidden="true"></i>';

        const replacementInput = document.createElement('input');
        replacementInput.type = 'text';
        replacementInput.className = `text_pole ${EXTENSION_ID}__replacement`;
        replacementInput.placeholder = '바꿀 단어';
        replacementInput.autocomplete = 'off';

        const removeButton = document.createElement('button');
        removeButton.type = 'button';
        removeButton.className = `menu_button ${EXTENSION_ID}__remove-pair`;
        removeButton.title = '치환 항목 삭제';
        removeButton.setAttribute('aria-label', '치환 항목 삭제');
        removeButton.innerHTML = '<i class="fa-solid fa-xmark" aria-hidden="true"></i>';
        removeButton.addEventListener('click', () => {
            row.remove();
            updateReplacementRows();
        });

        [searchInput, replacementInput].forEach(input => {
            input.addEventListener('keydown', event => {
                if (event.key === 'Enter') {
                    event.preventDefault();
                    event.stopPropagation();
                    runReplacement();
                }
            });
        });

        row.append(rowNumber, searchInput, arrow, replacementInput, removeButton);
        return row;
    };

    const addPairButton = document.createElement('button');
    addPairButton.type = 'button';
    addPairButton.className = `menu_button menu_button_icon ${EXTENSION_ID}__add-pair`;
    addPairButton.innerHTML = '<i class="fa-solid fa-plus" aria-hidden="true"></i><span>새 항목</span>';
    addPairButton.addEventListener('click', () => {
        const row = createReplacementRow();
        replacementList.append(row);
        updateReplacementRows();
        row.querySelector(`.${EXTENSION_ID}__search`).focus();
    });

    replacementList.append(createReplacementRow());
    updateReplacementRows();
    replacementHeading.append(replacementLabel, addPairButton);
    replacementSection.append(replacementHeading, replacementList);

    const applyButton = document.createElement('button');
    applyButton.type = 'button';
    applyButton.className = `menu_button menu_button_icon ${EXTENSION_ID}__apply`;
    applyButton.innerHTML = '<i class="fa-solid fa-wand-magic-sparkles" aria-hidden="true"></i> 치환 적용';

    const applyRow = document.createElement('div');
    applyRow.className = `${EXTENSION_ID}__apply-row`;
    const hint = document.createElement('span');
    hint.textContent = '위에서 아래 순서 · 영문 대소문자 무시';
    applyRow.append(hint, applyButton);

    body.append(
        sourceField,
        replacementSection,
        applyRow,
        resultField,
    );

    const setResultExpanded = expanded => {
        overlay.classList.toggle(`${EXTENSION_ID}__overlay--result-expanded`, expanded);
        expandButton.setAttribute('aria-pressed', String(expanded));
        expandButton.setAttribute('aria-label', expanded ? '결과 원래 크기로 보기' : '결과 크게 보기');
        expandButton.title = expanded ? '결과 원래 크기로 보기' : '결과 크게 보기';
        expandButton.innerHTML = expanded
            ? '<i class="fa-solid fa-compress" aria-hidden="true"></i>'
            : '<i class="fa-solid fa-expand" aria-hidden="true"></i>';
        resultArea.focus();
    };

    expandButton.addEventListener('click', () => {
        setResultExpanded(!overlay.classList.contains(`${EXTENSION_ID}__overlay--result-expanded`));
    });

    runReplacement = () => {
        const pairs = [...replacementList.querySelectorAll(`.${EXTENSION_ID}__replacement-row`)]
            .map(row => ({
                search: row.querySelector(`.${EXTENSION_ID}__search`).value,
                replacement: row.querySelector(`.${EXTENSION_ID}__replacement`).value,
            }))
            .filter(pair => pair.search.length > 0);

        if (pairs.length === 0) {
            notify('warning', '찾을 단어를 입력해주세요.');
            replacementList.querySelector(`.${EXTENSION_ID}__search`).focus();
            return;
        }

        resultArea.value = pairs.reduce(
            (text, pair) => replaceAllLiteral(text, pair.search, pair.replacement),
            source.text,
        );
        resultArea.focus();
    };

    applyButton.addEventListener('click', runReplacement);

    const dismiss = () => closePopup(overlay);
    overlay.querySelector(`.${EXTENSION_ID}__close`).addEventListener('click', dismiss);
    overlay.querySelector(`.${EXTENSION_ID}__dismiss`).addEventListener('click', dismiss);
    overlay.addEventListener('mousedown', event => {
        if (event.target === overlay) {
            dismiss();
        }
    });

    overlay.querySelector(`.${EXTENSION_ID}__copy`).addEventListener('click', async () => {
        const copied = await copyText(resultArea.value);
        notify(copied ? 'success' : 'error', copied ? '치환 결과를 복사했습니다.' : '복사하지 못했습니다.');
    });

    overlay.__escapeHandler = event => {
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            if (overlay.classList.contains(`${EXTENSION_ID}__overlay--result-expanded`)) {
                setResultExpanded(false);
            } else {
                dismiss();
            }
        }
    };
    document.addEventListener('keydown', overlay.__escapeHandler, true);

    document.body.appendChild(overlay);
    setTimeout(() => replacementList.querySelector(`.${EXTENSION_ID}__search`).focus(), 50);
}

function onDocumentClick(event) {
    const button = event.target.closest?.(`.${BUTTON_CLASS}`);
    if (!button) {
        if (event.target.closest?.('.mes')) {
            scheduleButtonsRefresh();
        }
        return;
    }

    event.preventDefault();
    event.stopPropagation();
    const messageId = getButtonMessageId(button);
    if (messageId !== null) {
        openReplacer(messageId);
    }
}

function onDocumentKeydown(event) {
    const button = event.target.closest?.(`.${BUTTON_CLASS}`);
    if (!button || (event.key !== 'Enter' && event.key !== ' ')) {
        return;
    }

    event.preventDefault();
    button.click();
}

function attachSillyTavernEvents() {
    if (eventsAttached) {
        return;
    }

    const context = getContext();
    if (!context?.eventSource || !context?.event_types) {
        setTimeout(attachSillyTavernEvents, 500);
        return;
    }

    const eventKeys = [
        'APP_READY',
        'CHAT_CHANGED',
        'CHARACTER_MESSAGE_RENDERED',
        'USER_MESSAGE_RENDERED',
        'MESSAGE_EDITED',
        'MESSAGE_UPDATED',
        'MESSAGE_SWIPED',
        'MORE_MESSAGES_LOADED',
    ];

    for (const key of eventKeys) {
        const eventName = context.event_types[key];
        if (eventName) {
            context.eventSource.on(eventName, () => scheduleButtonsRefresh(30));
        }
    }

    eventsAttached = true;
    scheduleButtonsRefresh();
}

function initialize() {
    if (!document.body) {
        document.addEventListener('DOMContentLoaded', initialize, { once: true });
        return;
    }

    if (initialized) {
        scheduleButtonsRefresh();
        attachSillyTavernEvents();
        return;
    }

    initialized = true;
    document.addEventListener('click', onDocumentClick);
    document.addEventListener('keydown', onDocumentKeydown);

    observer = new MutationObserver(() => scheduleButtonsRefresh(20));
    observer.observe(document.body, { childList: true, subtree: true });

    attachSillyTavernEvents();
    scheduleButtonsRefresh();

    // Catch chats that were already rendered before the extension finished loading.
    [100, 300, 700, 1500, 3000].forEach(delay => {
        setTimeout(addButtonsToRenderedMessages, delay);
    });
}

export function init() {
    initialize();
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initialize, { once: true });
} else {
    initialize();
}
