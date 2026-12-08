const COLLECTION_NAME = "引用过渡库";
const DIALOG_URL = "chrome://zotero/content/integration/citationDialog.xhtml";
const BUTTON_ID = "identifier-citation-wand";
const heading = "按标识符引用";
const attached = new Map();
const pending = new Map();
let saveQueue = Promise.resolve();
let removeRefreshCheck = () => {};

function startup() {
  try {
    removeRefreshCheck = installRefreshCheck();
  } catch (error) {
    Zotero.logError(error);
  }
  Services.ww.registerNotification(windowObserver);
  const windows = Services.wm.getEnumerator(null);
  while (windows.hasMoreElements()) {
    observeWindow(windows.getNext());
  }
}

function shutdown() {
  removeRefreshCheck();
  Services.ww.unregisterNotification(windowObserver);
  for (const [win, onLoad] of pending) {
    win.removeEventListener("load", onLoad);
  }
  pending.clear();
  for (const remove of attached.values()) {
    remove();
  }
  attached.clear();
}

const windowObserver = {
  observe(win, topic) {
    if (topic === "domwindowopened") {
      observeWindow(win);
    }
    if (topic === "domwindowclosed") {
      pending.delete(win);
      attached.get(win)?.();
    }
  }
};

function observeWindow(win) {
  const onLoad = () => {
    pending.delete(win);
    if (win.document.documentURI === DIALOG_URL) {
      addButton(win);
    }
  };
  if (win.document.readyState === "complete" && win.document.documentURI !== "about:blank") {
    onLoad();
  } else {
    pending.set(win, onLoad);
    win.addEventListener("load", onLoad, { once: true });
  }
}

function addButton(win) {
  const doc = win.document;
  const toolbar = doc.getElementById("top-level-btn-group");
  if (!toolbar || doc.getElementById(BUTTON_ID)) return;

  const button = doc.createElementNS("http://www.w3.org/1999/xhtml", "button");
  button.id = BUTTON_ID;
  button.type = "button";
  button.textContent = "🪄";
  button.className = "btn-icon";
  button.title = heading;
  button.setAttribute("aria-label", heading);
  button.dataset.dialogType = "citation";
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    void lookupAndCite(win, button);
  });
  toolbar.prepend(button);
  const removeCitationCheck = installCitationCheck(win);
  const remove = () => {
    attached.delete(win);
    removeCitationCheck();
    button.remove();
  };
  attached.set(win, remove);
  win.addEventListener("unload", remove, { once: true });
}

function isCitation(win) {
  return attached.has(win) && !win.closed && !win.accepted && win.DIALOG_STATE?.isCitingItems();
}

function normaliseDOI(value) {
  const clean = Zotero.Utilities.cleanDOI(String(value || ""));
  return clean ? clean.toLowerCase() : "";
}

async function getIdentifier(input) {
  if (/^https?:\/\//i.test(input)) {
    const url = new URL(input);
    if (url.username || url.password) return null;

    const pubmed = url.hostname === "pubmed.ncbi.nlm.nih.gov"
      && url.pathname.match(/^\/(\d+)\/?$/);
    if (pubmed) return { PMID: pubmed[1] };

    const embedded = normaliseDOI(decodeURIComponent(url.pathname));
    if (embedded && /^(?:dx\.)?doi\.org$/i.test(url.hostname)) return { DOI: embedded };

    // Citation metadata on publisher pages can identify papers whose URL contains no DOI.
    if (url.protocol !== "https:" || !/^([a-z0-9-]+\.)+[a-z]{2,}$/i.test(url.hostname)) return null;
    const response = await Zotero.HTTP.request("GET", url.href, {
      responseType: "document",
      timeout: 10000,
      errorDelayIntervals: []
    });
    const page = response.response;
    for (const meta of page?.querySelectorAll("meta[name], meta[property]") || []) {
      const name = (meta.getAttribute("name") || meta.getAttribute("property")).toLowerCase();
      if (!["citation_doi", "dc.identifier", "dc.identifier.doi", "prism.doi"].includes(name)) continue;
      const doi = normaliseDOI(meta.content);
      if (doi) return { DOI: doi };
    }
    return embedded ? { DOI: embedded } : null;
  }

  const identifiers = Zotero.Utilities.extractIdentifiers(input);
  const [identifier] = identifiers;
  return identifiers.length === 1 && (identifier.DOI || identifier.PMID) ? identifier : null;
}

function getPMID(extra) {
  return String(extra || "").match(/^PMID\s*:\s*(\d+)\s*$/im)?.[1];
}

function lookupKeys(identifier, metadata) {
  return {
    doi: normaliseDOI(identifier.DOI || metadata?.DOI),
    pmid: String(identifier.PMID || getPMID(metadata?.extra) || "")
  };
}

function findDuplicateGroups(items) {
  const entries = new Map();
  const byIdentifier = new Map();
  for (const item of items) {
    if (!item?.isRegularItem()) continue;
    const id = String(citationItemKey(item));
    const { doi, pmid } = lookupKeys({}, { DOI: item.getField("DOI"), extra: item.getField("extra") });
    if (!doi && !pmid) continue;
    const keys = [doi && `DOI: ${doi}`, pmid && `PMID: ${pmid}`].filter(Boolean);
    entries.set(id, { id, item, doi, pmid, keys });
    for (const key of keys) {
      if (!byIdentifier.has(key)) byIdentifier.set(key, []);
      byIdentifier.get(key).push(id);
    }
  }

  const seen = new Set();
  const visitedKeys = new Set();
  const groups = [];
  for (const first of entries.values()) {
    if (seen.has(first.id)) continue;
    const group = [first];
    seen.add(first.id);
    for (let index = 0; index < group.length; index++) {
      for (const key of group[index].keys) {
        if (visitedKeys.has(key)) continue;
        visitedKeys.add(key);
        for (const id of byIdentifier.get(key)) {
          if (seen.has(id)) continue;
          seen.add(id);
          group.push(entries.get(id));
        }
      }
    }
    if (group.length > 1) groups.push(group);
  }
  return groups;
}

async function planCitationRepairs(session) {
  const samples = new Map();
  const bibliography = session.bibliography;
  const uncited = new Set(Array.from(bibliography?.uncitedItemIDs || [], String));
  const protectedIDs = new Set([
    ...Array.from(bibliography?.omittedItemIDs || [], String),
    ...Object.keys(bibliography?.customEntryText || {})
  ]);
  const citationFields = Object.values(session.citationsByIndex);
  for (const citation of citationFields) {
    for (const entry of citation.citationItems) {
      const id = String(entry.id);
      if (!samples.has(id)) samples.set(id, { entry, fields: new Set() });
      samples.get(id).fields.add(citation);
    }
  }
  for (const id of uncited) {
    if (!samples.has(id)) samples.set(id, { fields: new Set() });
  }
  const ids = Array.from(samples.keys());
  if (ids.length < 2) return { repairs: [], skipped: [] };
  const byID = new Map(ids.map(id => [id, Zotero.Cite.getItem(id)]).filter(([, item]) => item));
  const groups = findDuplicateGroups(ids.map(id => byID.get(id)));
  const groupedIDs = new Set(groups.flatMap(group => group.map(entry => entry.id)));
  const withoutIdentifiers = new Set();
  const byTitle = new Map();
  for (const [id, item] of byID) {
    if (!item.isRegularItem()) continue;
    const title = item.getField("title");
    const year = item.getField("date").match(/\b\d{4}\b/)?.[0];
    if (!title || !year) continue;
    const key = `${title.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} ${year}`;
    if (!byTitle.has(key)) byTitle.set(key, []);
    byTitle.get(key).push(id);
    if (!normaliseDOI(item.getField("DOI")) && !getPMID(item.getField("extra"))) withoutIdentifiers.add(id);
  }
  const textChecks = new Map();
  const repairs = [];
  const skipped = [];
  for (const idsWithTitle of byTitle.values()) {
    if (idsWithTitle.length > 1 && idsWithTitle.some(id => withoutIdentifiers.has(id) && !groupedIDs.has(id))) {
      skipped.push(`${byID.get(idsWithTitle[0]).getField("title")}（题名和年份相同，部分条目缺少标识符）`);
    }
  }
  for (const group of groups) {
    const canonical = group[0];
    const title = canonical.item.getField("title") || canonical.keys[0];
    const dois = new Set(group.map(entry => entry.doi).filter(Boolean));
    const pmids = new Set(group.map(entry => entry.pmid).filter(Boolean));
    const fields = new Set(group.flatMap(entry => Array.from(samples.get(entry.id).fields)));
    if (dois.size > 1 || pmids.size > 1) {
      skipped.push(`${title}（DOI 或 PMID 有冲突）`);
      continue;
    }
    let protectedGroup = group.some(entry => protectedIDs.has(entry.id));
    for (const citation of fields) {
      if (protectedGroup) break;
      const properties = citation.properties;
      if (properties.dontUpdate || properties.custom) {
        protectedGroup = true;
      } else if (properties.plainCitation) {
        if (!textChecks.has(citation)) {
          textChecks.set(citation, await citation.field.getText() !== properties.plainCitation);
        }
        protectedGroup = textChecks.get(citation);
      }
    }
    if (protectedGroup) {
      skipped.push(`${title}（涉及手动修改或排除的引文）`);
      continue;
    }
    repairs.push({ canonical, sample: samples.get(canonical.id), duplicates: group.slice(1), title });
  }
  return { repairs, skipped };
}

function applyCitationRepairs(session, repairs) {
  const optionFields = ["locator", "label", "suppress-author", "author-only", "prefix", "suffix"];
  const replacements = new Map();
  const refreshedUncited = session.bibliography && new Set(session.bibliography.uncitedItemIDs);
  for (const { canonical, sample, duplicates } of repairs) {
    for (const duplicate of duplicates) {
      replacements.set(duplicate.id, { canonical, sample });
      if (refreshedUncited) {
        refreshedUncited.delete(duplicate.id);
        refreshedUncited.delete(duplicate.item.id);
      }
    }
    if (sample.entry && refreshedUncited) {
      refreshedUncited.delete(canonical.id);
      refreshedUncited.delete(canonical.item.id);
    }
  }

  const citationsByItemID = Object.create(null);
  for (const [index, citation] of Object.entries(session.citationsByIndex)) {
    const signature = entry => JSON.stringify([String(entry.id), ...optionFields.map(key => entry[key])]);
    const existing = new Set(citation.citationItems
      .filter(entry => !replacements.has(String(entry.id))).map(signature));
    citation.citationItems = citation.citationItems.flatMap(entry => {
      const replacement = replacements.get(String(entry.id));
      if (!replacement) return [entry];
      // The cited item changes; the locator, affixes, and other citation options belong to this occurrence.
      const { canonical, sample } = replacement;
      const updated = { ...entry, id: canonical.item.cslItemID || canonical.item.id };
      if (canonical.item.cslItemID) {
        updated.uris = sample.entry?.uris || canonical.item.cslURIs;
        updated.itemData = sample.entry?.itemData || canonical.item.cslItemData;
      }
      const key = signature(updated);
      if (existing.has(key)) return [];
      existing.add(key);
      return [updated];
    });
    for (const id of new Set(citation.citationItems.map(entry => entry.id))) {
      (citationsByItemID[id] ||= []).push(citation);
    }
    session.newIndices[index] = true;
  }
  if (refreshedUncited) session.bibliography.uncitedItemIDs = refreshedUncited;
  session.citationsByItemID = citationsByItemID;
  session.bibliographyHasChanged = true;
  // Rebuild both supported citation processors before Zotero writes the fields back to Word.
  session.rebuildCiteprocState = true;
}

function installRefreshCheck() {
  const integration = Zotero.Integration;
  const commands = integration?.Interface?.prototype;
  const sessions = integration?.Session?.prototype;
  const refresh = commands?.refresh;
  const processFields = sessions?._processFields;
  if (typeof refresh !== "function" || typeof processFields !== "function") return () => {};

  const refreshing = new WeakSet();
  const checkedRefresh = async function (...args) {
    if (this._session?.agent !== "WinWord") return refresh.apply(this, args);
    const session = this._session;
    refreshing.add(session);
    try {
      return await refresh.apply(this, args);
    } finally {
      refreshing.delete(session);
    }
  };
  const checkedFields = async function (...args) {
    const result = await processFields.apply(this, args);
    if (!refreshing.has(this)) return result;
    let plan;
    try {
      plan = await planCitationRepairs(this);
    } catch (error) {
      Zotero.logError(error);
      await this.displayAlert("本次未能核对重复引文，Zotero 将继续正常刷新。", 1, 0);
      return result;
    }
    const { repairs, skipped } = plan;
    if (!repairs.length && !skipped.length) return result;
    const unresolved = skipped.length ? ["需要手动核对：", ...skipped] : [];
    if (!repairs.length) {
      await this.displayAlert(unresolved.join("\n"), 1, 0);
      return result;
    }
    const lines = repairs.map(({ canonical, title, duplicates }, index) =>
      `${index + 1}. ${title}（${canonical.keys.join("，")}，${duplicates.length + 1} 条记录）`);
    const message = [
      `发现 ${repairs.length} 组重复文献：`, ...lines, ...unresolved,
      "是否统一当前文档的引文并刷新参考文献？选择「否」将继续普通刷新。"
    ].join("\n");
    // Zotero's Windows Word bridge returns 1 for Yes.
    if (await this.displayAlert(message, 1, 2) === 1 && refreshing.has(this)) {
      applyCitationRepairs(this, repairs);
    }
    return result;
  };
  commands.refresh = checkedRefresh;
  sessions._processFields = checkedFields;
  return () => {
    if (commands.refresh === checkedRefresh) commands.refresh = refresh;
    if (sessions._processFields === checkedFields) sessions._processFields = processFields;
  };
}

function matchesIdentifier(item, { doi, pmid }) {
  return item.isRegularItem()
    && ((doi && normaliseDOI(item.getField("DOI")) === doi)
      || (pmid && getPMID(item.getField("extra")) === pmid));
}

function citationItemKey(item) {
  return item.cslItemID || item.id;
}

function checkCitationSelection(items, citedItems, currentItems) {
  const selected = [];
  const replacements = [];
  for (const item of items) {
    const keys = lookupKeys({}, { DOI: item.getField("DOI"), extra: item.getField("extra") });
    const candidates = new Map();
    for (const candidate of [...citedItems, ...currentItems, ...selected]) {
      if (matchesIdentifier(candidate, keys)) {
        candidates.set(citationItemKey(candidate), candidate);
      }
    }
    const key = citationItemKey(item);
    if (!candidates.has(key) && candidates.size > 1) {
      throw new Error("这篇论文已经对应多个引文条目。请从「已引用」中选择要沿用的条目。");
    }
    const replacement = !candidates.has(key) && candidates.values().next().value;
    if (replacement) replacements.push(item.getField("title"));
    const resolved = replacement || item;
    const resolvedKey = citationItemKey(resolved);
    if (!replacement || ![...currentItems, ...selected].some(candidate => citationItemKey(candidate) === resolvedKey)) {
      selected.push(resolved);
    }
  }
  return { selected, replacements };
}

function installCitationCheck(win) {
  const manager = win.IOManager;
  const add = manager?.addItemsToCitation;
  if (typeof add !== "function") return () => {};

  let checking = false;
  const checkedAdd = async function (items, options) {
    if (!isCitation(win)) return add.call(this, items, options);
    if (checking || win.SearchHandler?.searching) return;
    checking = true;
    try {
      const io = win.arguments[0].wrappedJSObject;
      const citedItems = await io.getItems();
      if (!isCitation(win) || win.SearchHandler?.searching) return;
      const currentItems = win.CitationDataManager.items.map(bubble => bubble.item);
      const { selected, replacements } = checkCitationSelection(
        Array.isArray(items) ? items : [items], citedItems, currentItems
      );
      if (replacements.length) {
        const message = ["发现 DOI 或 PMID 相同的已引用条目。沿用它可以保持编号一致。", ...replacements].join("\n\n");
        const choice = Services.prompt.confirmEx(win, heading, message,
          Services.prompt.BUTTON_TITLE_IS_STRING * Services.prompt.BUTTON_POS_0 + Services.prompt.BUTTON_TITLE_CANCEL * Services.prompt.BUTTON_POS_1,
          "沿用已引用条目", null, null, null, {});
        if (choice !== 0 || !isCitation(win)) return;
      }
      if (selected.length) return await add.call(this, selected, options);
    } catch (error) {
      Zotero.logError(error);
      if (isCitation(win)) {
        const message = /^[\u4e00-\u9fff]/.test(error.message) ? error.message : "暂时无法核对本次引用，请重新选择文献。";
        Services.prompt.alert(win, heading, message);
      }
    } finally {
      checking = false;
    }
  };
  manager.addItemsToCitation = checkedAdd;
  return () => {
    if (manager.addItemsToCitation === checkedAdd) manager.addItemsToCitation = add;
  };
}

async function findExisting(identifier, metadata, libraryID = Zotero.Libraries.userLibraryID) {
  const keys = lookupKeys(identifier, metadata);
  const { doi, pmid } = keys;
  const conditions = [];
  if (doi) conditions.push(["DOI", doi]);
  if (pmid) conditions.push(["extra", pmid]);
  for (const [field, value] of conditions) {
    const search = new Zotero.Search();
    search.libraryID = libraryID;
    search.addCondition(field, "contains", value);
    const matches = await Zotero.Items.getAsync(await search.search());
    await Zotero.Items.loadDataTypes(matches);
    const exact = matches.find(item => !item.deleted && matchesIdentifier(item, keys));
    if (exact) return exact;
  }
  return null;
}

function findCited(citedItems, identifier, metadata) {
  const keys = lookupKeys(identifier, metadata);
  const matches = citedItems.filter(item => matchesIdentifier(item, keys));
  if (matches.length > 1) {
    throw new Error("这篇论文已在当前文档中被引用为不同条目。请用「添加/编辑引文」将重复引用改为同一个条目，再刷新参考文献。");
  }
  return matches[0];
}

async function resolveIdentifier(identifier, citedItems) {
  const cited = findCited(citedItems, identifier);
  if (cited) return { existing: cited, fromDocument: true };

  const existing = await findExisting(identifier);
  // If the direct library match cannot be compared with other citations by DOI,
  // resolve the alternate identifier before choosing a library copy.
  if (existing) {
    const identifiers = { DOI: existing.getField("DOI"), extra: existing.getField("extra") };
    const alternate = findCited(citedItems, identifier, identifiers);
    if (alternate) return { existing: alternate, fromDocument: true };
    if (lookupKeys(identifier, identifiers).doi || !citedItems.length) return { existing };
  }

  const translator = new Zotero.Translate.Search();
  translator.setIdentifier(identifier);
  let matches;
  try {
    const available = await translator.getTranslators();
    if (!available.length) return existing ? { existing } : null;
    translator.setTranslator(available);
    matches = await translator.translate({ libraryID: false, saveAttachments: false });
  } catch (error) {
    if (!existing) throw error;
    Zotero.logError(error);
    return { existing };
  }
  const metadata = matches.length === 1 ? matches[0] : null;
  if (!metadata?.title || !metadata.itemType) return existing ? { existing } : null;
  const citedFromMetadata = findCited(citedItems, identifier, metadata);
  if (citedFromMetadata) return { existing: citedFromMetadata, fromDocument: true };
  return { metadata, existing: existing || await findExisting(identifier, metadata) };
}

function getSaveDestinations(existing) {
  if (existing?.cslItemID) return [];
  const destinations = [];
  for (const library of Zotero.Libraries.getAll()) {
    const { libraryID } = library;
    if (!library.editable || !["user", "group"].includes(library.libraryType)
      || (existing && existing.libraryID !== libraryID)) continue;
    const collections = Zotero.Collections.getByLibrary(libraryID, true);
    const byID = new Map(collections.map(collection => [collection.id, collection]));
    if (!existing) destinations.push({ libraryID, label: library.name });
    for (const collection of collections) {
      const names = [collection.name];
      for (let parent = byID.get(collection.parentID); parent; parent = byID.get(parent.parentID)) {
        names.unshift(parent.name);
      }
      destinations.push({ libraryID, collectionID: collection.id, label: [library.name, ...names].join(" → ") });
    }
  }
  return destinations;
}

function confirmCitation(win, result, title, byline) {
  const destinations = getSaveDestinations(result.existing);
  const prompt = Services.prompt;
  const base = prompt.BUTTON_TITLE_IS_STRING * prompt.BUTTON_POS_0 + prompt.BUTTON_TITLE_CANCEL * prompt.BUTTON_POS_1;
  const flags = base + (destinations.length ? prompt.BUTTON_TITLE_IS_STRING * prompt.BUTTON_POS_2 : 0);
  let destination;
  while (isCitation(win)) {
    const source = result.fromDocument ? "沿用当前 Word 文档已引用的条目。"
      : result.existing ? "使用 Zotero 中的已有条目。" : "";
    const location = destination ? `保存位置：${destination.label}`
      : result.existing ? "" : `保存位置：我的文库 → ${COLLECTION_NAME}（默认）`;
    const message = [title, byline, source, location].filter(Boolean).join("\n\n");
    const choice = prompt.confirmEx(win, heading, message, flags,
      !result.existing || destination ? "保存并引用" : "插入引用",
      null, destinations.length ? "选择保存位置…" : null, null, {});
    if (!isCitation(win)) return null;
    if (choice === 0) return { destination };
    if (choice !== 2) return null;
    const labels = [result.existing ? "仅引用已有条目" : `我的文库 → ${COLLECTION_NAME}（默认）`,
      ...destinations.map(target => target.label)];
    const selected = { value: destination ? destinations.indexOf(destination) + 1 : 0 };
    if (prompt.select(win, heading, "选择本次引用的保存位置", labels, selected)) {
      destination = destinations[selected.value - 1];
    }
  }
  return null;
}

async function saveIfNeeded(win, identifier, result, destination) {
  if (result.existing && !destination) return result.existing;
  // Serialize writes so two requests reuse the same collection and item.
  const operation = saveQueue.then(async () => {
    if (!isCitation(win)) return null;
    const libraryID = destination?.libraryID ?? Zotero.Libraries.userLibraryID;
    const library = Zotero.Libraries.get(libraryID);
    let collection = destination?.collectionID ? Zotero.Collections.get(destination.collectionID) : null;
    if (!library?.editable || (destination?.collectionID
      && (!collection || collection.deleted || collection.libraryID !== libraryID))) {
      throw new Error("所选保存位置已不可用，请重新选择。");
    }
    const existing = result.existing || await findExisting(identifier, result.metadata, libraryID);
    if (!isCitation(win)) return null;
    if (existing) {
      if (collection && existing.libraryID === libraryID && !existing.inCollection(collection.id)) {
        existing.addToCollection(collection.id);
        await existing.saveTx();
      }
      return existing;
    }
    if (!destination) collection = Zotero.Collections.getByLibrary(libraryID).find(c => c.name === COLLECTION_NAME);
    if (!destination && !collection) {
      collection = new Zotero.Collection();
      collection.libraryID = libraryID;
      collection.name = COLLECTION_NAME;
      await collection.saveTx();
    }
    if (!isCitation(win)) return null;
    const ItemSaver = Zotero.Translate.ItemSaver;
    const saver = new ItemSaver({ libraryID, collections: collection ? [collection.id] : [], attachmentMode: ItemSaver.ATTACHMENT_MODE_IGNORE });
    const [item] = await saver.saveItems([result.metadata], () => {});
    return item;
  });
  saveQueue = operation.catch(() => {});
  return operation;
}

async function insertCitation(win, item, fromDocument) {
  const doc = win.document;
  const bubbleInput = doc.getElementById("bubble-input");
  const accept = doc.getElementById("accept-button");
  if (!bubbleInput?.getAllBubbles || !accept || !win.DIALOG_STATE.loaded) return false;

  // Use the same native event as dragging a library item into the citation.
  const index = bubbleInput.getAllBubbles().length;
  let count = 0;
  while (isCitation(win) && win.SearchHandler?.searching && count++ < 60) {
    await Zotero.Promise.delay(50);
  }
  if (!isCitation(win) || win.SearchHandler?.searching) return false;
  if (fromDocument) {
    // Pass the native cited item through unchanged, including embedded references.
    await win.IOManager.addItemsToCitation([item], { index });
  } else {
    bubbleInput.dispatchEvent(new win.CustomEvent("add-dragged-item", {
      bubbles: true,
      detail: { itemIDs: [String(item.id)], index }
    }));
  }
  for (let attempt = 0; isCitation(win) && attempt < 60; attempt++) {
    if (bubbleInput.getAllBubbles().length > index && !accept.disabled && !win.SearchHandler?.searching) {
      accept.click();
      return Boolean(win.accepted);
    }
    await Zotero.Promise.delay(50);
  }
  return false;
}

function splitCitationInput(value) {
  const input = value.trim();
  if (!input) return [];
  if (/^\d+(?:[\s,，、;；]+\d+)*[\s,，、;；]*$/.test(input)) {
    return input.match(/\d+/g);
  }
  // A comma or semicolon can be part of a DOI or URL. Split only at an explicit item boundary.
  return input.split(/\r\n|[\r\n]|[,，、;；]+\s+(?=https?:\/\/|10\.\d+\/|PMID\s*[:：])|[ \t]+(?=https?:\/\/|10\.\d+\/|PMID\s*[:：])/i)
    .map(value => value.trim()).filter(Boolean);
}

function citationTextDialog(win, { label, value = "", readOnly = false, actions }) {
  const doc = win.document;
  const create = tag => doc.createElementNS("http://www.w3.org/1999/xhtml", tag);
  const dialog = create("dialog");
  const text = create("label");
  const area = create("textarea");
  const controls = create("div");
  Object.assign(dialog.style, { width: "min(36em, 90vw)", maxHeight: "88vh", overflow: "auto",
    padding: "12px", border: "1px solid GrayText", borderRadius: "8px", color: "CanvasText", background: "Canvas" });
  text.textContent = label;
  area.id = "identifier-citation-multiline";
  text.htmlFor = area.id;
  area.value = value;
  area.readOnly = readOnly;
  area.spellcheck = false;
  Object.assign(area.style, { display: "block", boxSizing: "border-box", width: "100%", height: "min(15em, 43vh)", margin: "8px 0" });
  Object.assign(controls.style, { display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: "6px" });
  dialog.append(text, area, controls);
  return new Promise((resolve, reject) => {
    const shieldKey = event => {
      if (dialog.contains(event.target) && ["Enter", "Escape"].includes(event.key)) event.stopPropagation();
    };
    const unload = () => finish(null);
    const finish = result => {
      win.removeEventListener("keydown", shieldKey, true);
      win.removeEventListener("unload", unload);
      if (dialog.open) dialog.close();
      dialog.remove();
      resolve(result);
    };
    for (const [index, caption] of actions.entries()) {
      const button = create("button");
      button.type = "button";
      button.textContent = caption;
      button.addEventListener("click", () => finish({ index, value: area.value }));
      controls.append(button);
    }
    dialog.addEventListener("cancel", event => {
      event.preventDefault();
      finish(null);
    });
    win.addEventListener("keydown", shieldKey, true);
    win.addEventListener("unload", unload, { once: true });
    try {
      doc.body.append(dialog);
      dialog.showModal();
      if (readOnly) controls.firstElementChild.focus();
      else area.focus();
    } catch (error) {
      win.removeEventListener("keydown", shieldKey, true);
      win.removeEventListener("unload", unload);
      dialog.remove();
      reject(error);
    }
  });
}

function describeCitation(result) {
  const { existing, metadata } = result;
  const title = existing ? existing.getField("title") : metadata.title;
  const date = existing ? existing.getField("date") : metadata.date;
  const creators = existing ? existing.getCreators() : metadata.creators;
  const author = creators?.[0]?.lastName || creators?.[0]?.name;
  return { title, byline: [author, date].filter(Boolean).join(" · ") };
}

async function lookupCitationBatch(win, inputs, citedItems) {
  const entries = [];
  const notes = [];
  const seen = new Set();
  let previousPMIDLookup = 0;
  for (const input of inputs) {
    if (!isCitation(win)) return null;
    try {
      const identifier = /^\d+$/.test(input) ? { PMID: input } : await getIdentifier(input);
      if (!identifier) {
        notes.push(`无法识别：${input}`);
        continue;
      }
      const inputKey = identifier.PMID ? `pmid:${identifier.PMID}` : `doi:${normaliseDOI(identifier.DOI)}`;
      if (seen.has(inputKey)) {
        notes.push(`重复输入：${input}`);
        continue;
      }
      if (identifier.PMID) {
        const pause = 350 - (Date.now() - previousPMIDLookup);
        if (pause > 0) await Zotero.Promise.delay(pause);
        if (!isCitation(win)) return null;
        previousPMIDLookup = Date.now();
      }
      const result = await resolveIdentifier(identifier, citedItems);
      if (!result) {
        notes.push(`未找到：${input}`);
        continue;
      }
      const metadata = result.existing
        ? { DOI: result.existing.getField("DOI"), extra: result.existing.getField("extra") } : result.metadata;
      const { doi, pmid } = lookupKeys(identifier, metadata);
      const keys = [inputKey, doi && `doi:${doi}`, pmid && `pmid:${pmid}`,
        result.existing && `item:${citationItemKey(result.existing)}`].filter(Boolean);
      const duplicate = keys.some(key => seen.has(key));
      for (const key of keys) seen.add(key);
      if (duplicate) notes.push(`重复输入：${input}`);
      else entries.push({ input, identifier, result, ...describeCitation(result) });
    } catch (error) {
      Zotero.logError(error);
      notes.push(`无法核对：${input}`);
    }
  }
  return { entries, notes };
}

async function citeBatch(win, inputs, citedItems) {
  const batch = await lookupCitationBatch(win, inputs, citedItems);
  if (!batch || !isCitation(win)) return;
  const { entries, notes } = batch;
  const hasNew = entries.some(entry => !entry.result.existing);
  const destinations = hasNew ? getSaveDestinations() : [];
  let destination;
  while (isCitation(win)) {
    const lines = entries.map(({ title, byline, input }, index) =>
      `${index + 1}. ${title}${byline ? ` · ${byline}` : ""}\n   ${input}`);
    if (notes.length) lines.push("", ...notes);
    const label = entries.length
      ? `核对 ${entries.length} 篇可引用文献${hasNew ? ` · 保存位置：${destination?.label || COLLECTION_NAME}` : ""}`
      : "没有查到可以引用的文献";
    const actions = entries.length ? ["插入这一组", "取消"] : ["关闭"];
    if (destinations.length) actions.push("选择保存位置…");
    const decision = await citationTextDialog(win, { label, value: lines.join("\n"), readOnly: true, actions });
    if (!decision || !entries.length || decision.index === 1 || !isCitation(win)) return;
    if (decision.index === 0) break;
    const labels = [`我的文库 → ${COLLECTION_NAME}（默认）`, ...destinations.map(target => target.label)];
    const selected = { value: 0 };
    if (Services.prompt.select(win, heading, "为本批新增文献选择保存位置", labels, selected)) {
      destination = destinations[selected.value - 1];
    }
  }
  const items = new Map();
  const failures = [];
  for (const { input, identifier, result } of entries) {
    if (!isCitation(win)) return;
    try {
      const item = await saveIfNeeded(win, identifier, result, result.existing ? undefined : destination);
      if (item) items.set(citationItemKey(item), item);
    } catch (error) {
      Zotero.logError(error);
      failures.push(input);
    }
  }
  if (!isCitation(win)) return;
  if (failures.length) {
    Services.prompt.alert(win, heading, `以下文献入库失败：\n${failures.join("\n")}`);
  }
  if (!isCitation(win) || !items.size) return;
  const bubbles = win.document.getElementById("bubble-input");
  const accept = win.document.getElementById("accept-button");
  const index = bubbles.getAllBubbles().length;
  await win.IOManager.addItemsToCitation(Array.from(items.values()), { index });
  if (!isCitation(win)) return;
  if (bubbles.getAllBubbles().length > index && !accept.disabled) accept.click();
  else Services.prompt.alert(win, heading, "引文尚未插入，请核对 Zotero 引文窗口后重试。");
}

async function lookupAndCite(win, button) {
  if (!isCitation(win) || button.disabled) return;
  button.disabled = true;
  button.textContent = "…";
  try {
    const input = await citationTextDialog(win, {
      label: "粘贴 DOI、PMID 或论文链接。多篇可换行，PMID 也可用空格或顿号分隔。",
      actions: ["查询", "取消"]
    });
    if (!input || input.index !== 0 || !isCitation(win)) return;
    const inputs = splitCitationInput(input.value);
    if (!inputs.length) return;

    const io = win.arguments[0].wrappedJSObject;
    // Zotero waits for the document's citation data and excludes the field being edited.
    const citedItems = await io.getItems();
    if (!isCitation(win)) return;
    if (inputs.length > 1) return await citeBatch(win, inputs, citedItems);
    const identifier = /^\d+$/.test(inputs[0]) ? { PMID: inputs[0] } : await getIdentifier(inputs[0]);
    if (!identifier) throw new Error("未识别到标识符。可以直接粘贴 DOI、PMID 或 PubMed 链接。");
    const result = await resolveIdentifier(identifier, citedItems);
    if (!result) throw new Error("未找到可引用的条目。请核对 DOI 或 PMID 后重试。");
    if (!isCitation(win)) return;

    const { title, byline } = describeCitation(result);
    const confirmed = confirmCitation(win, result, title, byline);
    if (!confirmed || !isCitation(win)) return;

    const item = await saveIfNeeded(win, identifier, result, confirmed.destination);
    if (isCitation(win) && (!item || !await insertCitation(win, item, result.fromDocument))) {
      throw new Error("请在当前引文框按题名选中条目，再确认插入。");
    }
  } catch (error) {
    Zotero.logError(error);
    if (isCitation(win)) {
      const message = /^[\u4e00-\u9fff]/.test(error.message) ? error.message : "操作失败。请核对标识符或网络连接后重试。";
      Services.prompt.alert(win, heading, message);
    }
  } finally {
    button.disabled = false;
    button.textContent = "🪄";
  }
}
