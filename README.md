# Word Identifier Citation for Zotero

[中文](#中文) · [English](#english)

## 中文

在 Microsoft Word 的 Zotero 引文窗口里粘贴 DOI、PMID 或 PubMed 文章链接，核对题名后直接插入引文。插件面向 **Windows 桌面版 Word + Zotero 10.0.8**，生成的引文仍由 Zotero 管理。

### 功能

- **单篇和批量引用。** 一次粘贴一条或多条标识。混合粘贴 DOI、PMID 和链接时，建议一行一篇。纯 PMID 列表也支持空格、顿号、中英文逗号和分号。核对题名、重复输入和未查到的条目后，可以一次插入一组引文。
- **指定保存位置。** 优先复用当前文档已引用的匹配条目，其次查询个人文库。新条目默认存到「我的文库 → 引用过渡库」。确认时可为新条目选择已有分类或可写的群组文库，也可将已有条目加入其所在文库的其他分类。
- **核对重复引文。** 在 Word 的「添加/编辑引文」里选中同一 DOI 或 PMID 的另一条记录时，可以沿用当前文档已引用的条目。点「Zotero → 刷新」也能检查已有引文，确认一次后批量修复可确认的重复项。标识符冲突或涉及手动修改的条目会提示核对。Zotero 文库里的记录会保留。

### 安装与使用

1. 下载 [word-identifier-citation-0.1.7.xpi](./word-identifier-citation-0.1.7.xpi)。
2. 在桌面 Zotero 中打开「工具 → 插件」，点齿轮，选择「从文件安装插件」并打开 .xpi。
3. 在 Word 中点击「Zotero → 添加/编辑引文」，点搜索框旁的 🪄，粘贴标识并查询，核对后确认插入。

插件保存文献题录。PDF 附件可以在 Zotero 中另行获取。

## English

Paste a DOI, PMID, or PubMed article link into Zotero’s citation dialog in Microsoft Word. Review the matched title and insert the citation directly. The add-on targets **Zotero 10.0.8 with desktop Word on Windows**. Zotero continues to manage the citations and bibliography.

### Features

- **Single and batch citations.** Paste one or more identifiers. Use one entry per line when mixing DOIs, PMIDs, and article links. PMID-only lists also accept whitespace, commas, semicolons, and Chinese list separators. Review matched titles, duplicate inputs, and unresolved entries before inserting the matches as one citation group.
- **Choose where new items go.** The add-on looks for an exact match among references already cited in the document, then in your personal library. New items go to a staging collection by default. At confirmation, you can choose an existing collection or a writable group library for a new item. Existing items can be added to other collections in the same library.
- **Check for duplicate citations.** If you select a separate Zotero record for a DOI or PMID already cited in the document, you can reuse the cited record. Zotero’s Refresh command also checks existing citations and lets you confirm a batch repair. Conflicting identifiers and manually edited citations are flagged for review. Library records are retained.

### Install and use

1. Download [word-identifier-citation-0.1.7.xpi](./word-identifier-citation-0.1.7.xpi).
2. In Zotero, go to **Tools → Plugins**, click the gear, choose **Install Plugin From File**, and open the .xpi.
3. In Word, click **Zotero → Add/Edit Citation**. Click the 🪄 next to the search box, paste the identifiers, and review the results before inserting the citation.

The add-on saves bibliographic metadata. PDF attachments can be retrieved separately in Zotero.
