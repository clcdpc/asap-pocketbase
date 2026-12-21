const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { JSDOM } = require('jsdom');

(async () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'asap-research-'));
  const dom = new JSDOM('<section id="links"></section>', { url: 'https://localhost/staff/' });
  try {
    for (const name of ['research', 'catalog-queue', 'ui', 'session-identity', 'recent-requests', 'mutation-outcome']) {
      fs.copyFileSync(path.join(__dirname, '..', 'src', 'Asap.Web', 'Frontend', 'staff', 'js', `${name}.js`),
        path.join(temporary, `${name}.js`));
    }
    fs.writeFileSync(path.join(temporary, 'package.json'), '{"type":"module"}');
    global.document = dom.window.document;
    global.window = dom.window;
    const { applyPolarisResultToControls, createPolarisLookup, mergeCatalogValue, selectedStaffBibId, positivePolarisId,
      researchUrl, externalResearchLinks, renderResearchLinks, researchRecordUrl, researchRecordValue } = await import(pathToFileURL(path.join(temporary, 'research.js')).href);
    assert.equal(positivePolarisId('09001'), 9001);
    assert.equal(positivePolarisId(2147483647), 2147483647);
    for (const value of [null, undefined, '', 'bad', '0', '-1', '2147483648', 0, -1, 1.5, 2147483648]) {
      assert.equal(positivePolarisId(value), null);
    }
    assert.equal(selectedStaffBibId({ requestId: '9007199254740993', bibId: 9001 },
      '9007199254740993', '9001'), 9001);
    assert.equal(selectedStaffBibId(null, '9007199254740993', '9001'), null);
    assert.equal(selectedStaffBibId({ requestId: 'stale', bibId: 9001 },
      '9007199254740993', '9001'), null);
    assert.equal(selectedStaffBibId({ requestId: '9007199254740993', bibId: 9001 },
      '9007199254740993', '9002'), null);
    assert.equal(researchUrl('https://leap.example.test/bib/{{bibid}}', { bibid: '90/01' }, 'bibid'),
      'https://leap.example.test/bib/90%2F01');
    assert.equal(researchUrl('http://search.example.test/?q={{title}}', { title: 'A & B' }),
      'http://search.example.test/?q=A%20%26%20B');
    assert.equal(researchUrl('https://user:secret@search.example.test/?q={{title}}', { title: 'Book' }), '');
    assert.equal(researchUrl('javascript:alert(1)', { bibid: '9001' }), '');
    assert.equal(researchUrl('https://search.example.test/?q={{author}}', { author: 'Someone' }),
      'https://search.example.test/?q=Someone');
    assert.equal(researchRecordUrl({ leapBibUrlPattern: 'https://leap.test/{{bibid}}/{{author}}' }, 'bib', 7), '');
    assert.equal(researchUrl('https://leap.example.test/bib/', { bibid: '9001' }, 'bibid'), '');
    assert.equal(researchUrl('https:leap.example.test/bib/{{bibid}}', { bibid: 9001 }, 'bibid'), '');
    assert.equal(researchUrl('https:///leap.example.test/bib/{{bibid}}', { bibid: 9001 }, 'bibid'), '');
    assert.equal(researchUrl('https://leap.example.test/\\other/{{bibid}}', { bibid: 9001 }, 'bibid'), '');
    assert.equal(researchUrl('https://leap.example.test/bib/{{bibid}}', { bibid: '   ' }, 'bibid'), '');
    assert.equal(researchUrl(' https://leap.example.test/{{patron-id}}/{{patronId}} ',
      { 'patron-id': ' 70/01 ', patronId: ' 70/01 ' }), 'https://leap.example.test/70%2F01/70%2F01');
    assert.equal(researchUrl('https://leap.example.test/{{bibid}}/{{bibid}}',
      { bibid: '9001' }, 'bibid'), 'https://leap.example.test/9001/9001');

    const links = document.querySelector('#links');
    const recordResearch = { leapBibUrlPattern: 'https://leap.example.test/{{bibid}}',
      leapPatronUrlPattern: 'https://leap.example.test/{{patronId}}', patronId: 7001 };
    assert.equal(researchRecordUrl(recordResearch, 'bib', '9001'), 'https://leap.example.test/9001');
    assert.equal(researchRecordUrl(recordResearch, 'patron'), 'https://leap.example.test/7001');
    assert.equal(researchRecordUrl({ ...recordResearch, leapPatronUrlPattern: 123 }, 'patron'), '');
    for (const token of ['patron-id', 'patronId']) {
      const patronResearch = { patronId: 7001, leapPatronUrlPattern: `https://leap.example.test/patron/{{${token}}}` };
      assert.equal(researchRecordUrl(patronResearch, 'patron'), 'https://leap.example.test/patron/7001');
      const value = researchRecordValue('<unsafe patron label>', patronResearch, 'patron');
      assert.equal(value.textContent, '<unsafe patron label>');
      assert.equal(value.querySelector('unsafe'), null);
      assert.equal(value.target, '_blank'); assert.equal(value.rel, 'noopener noreferrer');
    }
    assert.equal(researchRecordUrl({ ...recordResearch, patronId: null }, 'patron'), '');
    assert.equal(researchRecordUrl({ ...recordResearch, patronId: 'bad' }, 'patron'), '');
    for (const patronId of [0, -1, 2147483648]) {
      assert.equal(researchRecordUrl({ ...recordResearch, patronId }, 'patron'), '');
    }
    assert.equal(researchRecordUrl(recordResearch, 'bib', 0), '');
    const recordLink = researchRecordValue('<unsafe patron label>', recordResearch, 'patron');
    assert.equal(recordLink.tagName, 'A'); assert.equal(recordLink.textContent, '<unsafe patron label>');
    assert.equal(recordLink.querySelector('unsafe'), null); assert.equal(recordLink.target, '_blank');
    assert.equal(recordLink.rel, 'noopener noreferrer');
    assert.equal(researchRecordValue('Patron', { ...recordResearch, leapPatronUrlPattern: 'javascript:{{patronId}}' }, 'patron').tagName, 'SPAN');
    const request = { title: 'A & B / C', identifier: '978 1', bibid: 9001, trustedBibId: 9001 };
    const saved = { title: ' Café & "O\'Brien" / why? 日本 ', identifier: ' à / "1" & ? ' };
    const provider = (label, query, sortOrder = 1) => ({ label, urlTemplate: 'https://search.example.test/?' + query, sortOrder });
    const sources = { externalSearchProviders: [
      provider('Both', 'q={{title}}&id={{identifier}}', 2), provider('Title', 'q={{title}}'),
      provider('Identifier', 'id={{identifier}}'), provider('   ', 'q={{title}}'),
      ...['{{patron-id}}', '{{patronId}}', '{{bibid}}', '{{barcode}}', '{{email}}', '{{Author}}',
        '{{title}', '{title}}', '{{title}}}'].map(token => provider('Invalid', 'q=' + token)),
      { label: 'Credentials', urlTemplate: 'https://user:pass@example.test/{{title}}' },
      { label: 'Scheme', urlTemplate: 'file:///{{identifier}}' }
    ] };
    const savedLinks = externalResearchLinks(saved, sources);
    assert.deepEqual(savedLinks.map(link => link.label), ['Title', 'Identifier', 'Both']);
    const params = new URL(savedLinks[2].url).searchParams;
    assert.deepEqual([...params], [['q', saved.title.trim()], ['id', saved.identifier.trim()]]);
    for (const [draft, labels] of [[{}, ['Title', 'Identifier', 'Both']], [{ identifier: '' }, ['Title']],
      [{ title: '   ' }, ['Identifier']], [{ title: '', identifier: '' }, []]]) {
      renderResearchLinks(links, saved, sources, draft);
      const anchors = [...links.querySelectorAll('a')];
      assert.deepEqual(anchors.map(a => a.textContent), labels);
      assert.deepEqual(anchors.map(a => a.href), externalResearchLinks(saved, sources, draft).map(link => link.url));
    }
    const book = { title: ' Example title ', author: " O'Brien & D’Arcy ", identifier: ' 012345678X ', patronId: 7001 };
    const author = "O'Brien%20%26%20D%E2%80%99Arcy", queryAuthor = 'O%27Brien%20%26%20D%E2%80%99Arcy';
    const searches = { externalSearchProviders: [
      { key: 'catalog_title_search', label: 'Catalog', sortOrder: 0,
        urlTemplate: 'https://catalog.test/{{author}}?q={{title}}&id={{identifier}}&by={{author}}#{{author}}' },
      provider('By', 'by={{author}}'), provider('ID', 'id={{identifier}}'), provider('Title', 'q={{title}}'),
      provider('Private', 'a={{author}}&p={{patronId}}'),
      { label: 'Variable host', urlTemplate: 'https://{{identifier}}.test/?q={{title}}' }
    ] };
    const expected = [
      { label: 'Catalog', url: `https://catalog.test/${author}?q=Example%20title&id=012345678X&by=${queryAuthor}#${author}` },
      { label: 'By', url: 'https://search.example.test/?by=' + queryAuthor },
      { label: 'ID', url: 'https://search.example.test/?id=012345678X' },
      { label: 'Title', url: 'https://search.example.test/?q=Example%20title' }
    ];
    assert.deepEqual(externalResearchLinks(book, searches), expected);
    assert.deepEqual(externalResearchLinks(book, searches, { author: '  ' }), expected.slice(2));
    assert.deepEqual(externalResearchLinks(book, searches, { author: '\u0085' }), expected.slice(2));
    assert.deepEqual(externalResearchLinks(book, searches, { title: '' }), expected.slice(1, 3));
    assert.deepEqual(externalResearchLinks(book, searches, { identifier: '' }), [expected[1], expected[3]]);
    renderResearchLinks(links, request, {
      leapBibUrlPattern: 'https://leap.example.test/bib/{{bibid}}',
      leapPatronUrlPattern: 'https://leap.example.test/patron/{{patronId}}',
      patronId: 7001,
      externalSearchProviders: [
        { sortOrder: 30, label: 'Identifier source', urlTemplate: 'https://search.example.test/?id={{identifier}}' },
        { sortOrder: 10, label: 'Title source', urlTemplate: 'https://search.example.test/?q={{title}}' },
        { sortOrder: 20, label: 'Disabled source', isEnabled: false,
          urlTemplate: 'https://search.example.test/?q={{title}}' },
        { sortOrder: 40, label: 'Missing author', urlTemplate: 'https://search.example.test/?q={{author}}' }
      ]
    });
    assert.deepEqual([...links.querySelectorAll('a')].map(link => link.textContent),
      ['Open BIB in LEAP', 'Title source', 'Identifier source']);
    assert.equal(links.querySelectorAll('a')[1].href, 'https://search.example.test/?q=A%20%26%20B%20%2F%20C');
    assert.equal(links.querySelectorAll('a')[2].href, 'https://search.example.test/?id=978%201');
    assert.equal(links.querySelector('a[href*="patron"]'), null,
      'The lower editor row leaves patron navigation beside patron context.');

    const record = { title: 'Book & film', identifier: '000701X', bibid: 75, trustedBibId: 75 };
    // .NET trims U+0085 but preserves literal U+FEFF. An existing escape must not be encoded twice.
    for (const suffix of ['\uFEFF', '%EF%BB%BF']) {
      const config = { leapBibUrlPattern: 'https://leap.example.test/#bib/{{bibid}}' + suffix };
      renderResearchLinks(links, record, config);
      assert.equal(links.querySelector('a').href, 'https://leap.example.test/#bib/75%EF%BB%BF');
      assert.equal(researchRecordUrl(config, 'bib', 75), 'https://leap.example.test/#bib/75%EF%BB%BF');
    }
    assert.equal(researchRecordUrl({ leapBibUrlPattern: '\u0085https://leap.example.test/{{bibid}}\u0085' }, 'bib', 75),
      'https://leap.example.test/75');
    assert.equal(researchRecordUrl({ leapBibUrlPattern: '\uFEFFhttps://leap.example.test/{{bibid}}' }, 'bib', 75), '');
    for (const host of ['leap\uFEFF.example.test', '\uFEFFleap.example.test', 'leap.example.test\uFEFF']) {
      const config = { leapBibUrlPattern: `https://${host}:8443/#bib/{{bibid}}\uFEFF` };
      renderResearchLinks(links, record, config);
      const expected = 'https://leap.example.test:8443/#bib/75%EF%BB%BF';
      assert.equal(researchRecordUrl(config, 'bib', 75), expected);
      assert.equal(links.querySelector('a').href, expected);
    }
    for (const pattern of ['{{identifier}}', '{{title}}', '{{author}}', '{{patron-id}}', '{{patronId}}',
      '{{unknown}}', '{extra}', '{{extra}', '}'].map(token => 'https://leap.example.test/#bib/{{bibid}}?item=' + token)
      .concat(['', 'https://leap.example.test/no-token', 'https://{{bibid}}.example.test/',
        'https://leap..example.test/#bib/{{bibid}}', 'https://.example.test/#bib/{{bibid}}',
        'https://leap.０/#bib/{{bibid}}',
        'https://leap\u200E.example.test/#bib/{{bibid}}', 'https://leap\uFF20.example.test/#bib/{{bibid}}',
        'https://@leap.example.test/{{bibid}}', 'https://leap.example.test/{{{bibid}}}'])) {
      const config = { leapBibUrlPattern: pattern };
      renderResearchLinks(links, record, config);
      assert.equal(links.querySelector('a'), null, pattern);
      assert.equal(researchRecordUrl(config, 'bib', 75), '', pattern);
    }
    const repeated = { leapBibUrlPattern: 'https://leap.example.test/#bib/{{bibid}}?item={{bibid}}' };
    // The SQL/Chromium LEAP journey checks malformed Punycode before and after projection.
    for (const host of ['bücher.example.', 'xn--bcher-kva.example.']) {
      const config = { leapBibUrlPattern: `https://${host}/{{bibid}}` };
      renderResearchLinks(links, record, config);
      assert.equal(links.querySelector('a').href, 'https://xn--bcher-kva.example./75');
      assert.equal(researchRecordUrl(config, 'bib', 75), 'https://xn--bcher-kva.example./75');
    }
    renderResearchLinks(links, record, repeated);
    assert.equal(links.querySelector('a').href, 'https://leap.example.test/#bib/75?item=75');
    for (const trustedBibId of [null, undefined, 76]) {
      renderResearchLinks(links, { ...record, trustedBibId }, repeated);
      assert.equal(links.querySelector('a'), null);
    }

    renderResearchLinks(links, { ...request, bibid: 'not-a-bib' }, {
      leapBibUrlPattern: 'https://leap.example.test/bib/{{bibid}}', externalSearchProviders: []
    });
    assert.equal(links.querySelectorAll('a').length, 0);

    renderResearchLinks(links, request, {
      leapBibUrlPattern: 'https://leap.example.test/bib/{{bibid}}', externalSearchProviders: []
    }, { bibId: '09001' });
    assert.equal(links.querySelector('a').href, 'https://leap.example.test/bib/9001');
    renderResearchLinks(links, request, {
      leapBibUrlPattern: 'https://leap.example.test/bib/{{bibid}}', externalSearchProviders: []
    }, { bibId: '2147483648' });
    assert.equal(links.querySelectorAll('a').length, 0);

    renderResearchLinks(links, request, { externalSearchProviders: [] });
    assert.equal(links.hidden, true);
    assert.equal(links.querySelectorAll('a').length, 0);

    assert.equal(mergeCatalogValue('Catalog Title', ''), 'Catalog Title');
    assert.equal(mergeCatalogValue('Catalog Title', 'Catalog Title'), 'Catalog Title');
    assert.equal(mergeCatalogValue('Catalog Title', 'Patron Title'), 'Catalog Title (Patron Title)');
    assert.equal(mergeCatalogValue('Catalog Title', 'Catalog Title (Patron Title)'),
      'Catalog Title (Patron Title)');
    assert.equal(mergeCatalogValue('Catalog Title', 'Catalog Title: subtitle'), 'Catalog Title: subtitle');
    assert.equal(mergeCatalogValue('Alice Writer', 'A. Writer'), 'Alice Writer (A. Writer)');
    const reconciledAuthor = mergeCatalogValue('Alice Writer', 'A. Writer');
    assert.equal(mergeCatalogValue('Alice Writer', reconciledAuthor), reconciledAuthor);

    const makeControl = (value, disabled = false) => {
      const control = document.createElement('input');
      control.value = value;
      control.disabled = disabled;
      return control;
    };
    const catalogSelection = {
      bibId: 9001,
      title: 'Catalog Title',
      author: 'Alice Writer',
      identifier: '9782222222222'
    };
    const blankIdentifierControls = {
      bib: makeControl(''),
      title: makeControl(''),
      author: makeControl(''),
      identifier: makeControl('')
    };
    applyPolarisResultToControls(catalogSelection, blankIdentifierControls);
    assert.equal(blankIdentifierControls.bib.value, '9001');
    assert.equal(blankIdentifierControls.identifier.value, '', 'Selection cannot fill an identifier.');
    assert.equal(blankIdentifierControls.author.value, '', 'Selection cannot fill an author.');
    const populatedIdentifierControls = {
      bib: makeControl(''),
      title: makeControl('Patron Title'),
      author: makeControl('A. Writer'),
      identifier: makeControl('9781111111111')
    };
    applyPolarisResultToControls(catalogSelection, populatedIdentifierControls);
    const reconciledTitle = 'Catalog Title (Patron Title)';
    const retainedAuthor = 'A. Writer';
    assert.equal(populatedIdentifierControls.title.value, reconciledTitle);
    assert.equal(populatedIdentifierControls.author.value, retainedAuthor);
    assert.equal(populatedIdentifierControls.identifier.value, '9781111111111');
    applyPolarisResultToControls(catalogSelection, populatedIdentifierControls);
    assert.equal(populatedIdentifierControls.title.value, reconciledTitle);
    assert.equal(populatedIdentifierControls.author.value, retainedAuthor);
    const lockedIdentifierControls = {
      bib: makeControl(''),
      title: makeControl(''),
      author: makeControl(''),
      identifier: makeControl('9783333333333', true)
    };
    applyPolarisResultToControls(catalogSelection, lockedIdentifierControls);
    assert.equal(lockedIdentifierControls.identifier.value, '9783333333333');

    document.body.insertAdjacentHTML('beforeend', `
      <dialog id="polaris-dialog" aria-labelledby="polaris-dialog-title">
        <select id="polaris-mode"><option value="title">Title</option></select>
        <label id="polaris-query-field"><span id="polaris-query-label"></span><input id="polaris-query"></label>
        <div id="polaris-pair-fields"><input id="polaris-title"><input id="polaris-author"></div>
        <nav id="polaris-pages"><button id="polaris-previous"></button><button id="polaris-next"></button></nav>
        <p id="polaris-status"></p><p id="polaris-ownership-status"></p><ul id="polaris-results"></ul>
        <form id="polaris-form"></form><button id="close-polaris"></button>
        <button id="polaris-add-author" type="button"></button><section id="polaris-confirmation" hidden></section>
      </dialog>`);
    const dialog = document.querySelector('#polaris-dialog');
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; };
    const outgoingBodies = [];
    const exactDetail = {
      bibId: 9001,
      title: 'Catalog Title',
      author: 'Alice Writer',
      publication: '',
      format: null,
      identifier: '',
      publisher: 'Exact Catalog Publisher',
      holdingsSummary: {
        myLibraryCount: 3,
        otherLibraryCount: 4,
        consortiumCount: 7,
        isHoldable: true,
        hasHoldableAtMyLibrary: true
      },
      holdingsUnavailable: false,
      patronHasHold: true
    };
    const searchRow = {
      bibId: 9001,
      title: 'Search Row Title',
      author: 'Search Row Author',
      publication: '2026',
      format: 'Book',
      identifier: '9780000000001',
      materialTypeId: 2
    };
    const lookup = createPolarisLookup({
      authorizedJson: async (url, options) => {
        assert.equal(url, '/api/asap/staff/bib-lookup');
        outgoingBodies.push(options.body);
        if (options.body.mode === 'bib') return exactDetail;
        return {
          ...options.body, hasNextPage: false, hasPreviousPage: false, status: 'found',
          totalMatches: 1,
          results: [searchRow]
        };
      },
      isAbortError: () => false,
      announce: () => {}
    });
    lookup.open({
      requestId: '9007199254740993',
      libraryOrgId: 2,
      mode: 'title',
      query: 'Bigint title',
      isCurrent: () => true,
      canApply: false,
      apply: () => assert.fail('A search result should not be applied by the identity test')
    });
    document.querySelector('#polaris-form').dispatchEvent(new dom.window.Event('submit', {
      bubbles: true,
      cancelable: true
    }));
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(typeof outgoingBodies[0].requestId, 'string');
    assert.equal(outgoingBodies[0].requestId, '9007199254740993');
    assert.equal(JSON.parse(JSON.stringify(outgoingBodies[0])).requestId, '9007199254740993');
    const resultCard = document.querySelector('.polaris-result');
    assert.equal(resultCard.querySelector('.polaris-format-label').textContent, 'Book');
    assert.doesNotMatch(resultCard.querySelector('.polaris-metadata').textContent, /Format:/);
    assert.match(resultCard.querySelector('.polaris-metadata').textContent, /Identifier: 9780000000001 · BIB: 9001/);
    const artwork = resultCard.querySelector('.polaris-format-artwork');
    assert.equal(artwork.getAttribute('aria-hidden'), 'true');
    assert.equal(artwork.querySelector('img').hidden, true, 'Loading icons retain generic geometry.');
    artwork.querySelector('img').dispatchEvent(new dom.window.Event('load'));
    assert.equal(artwork.querySelector('img').hidden, false);
    assert.equal(artwork.querySelector('.polaris-format-fallback').hidden, true);
    artwork.querySelector('img').dispatchEvent(new dom.window.Event('error'));
    assert.equal(artwork.querySelector('img'), null, 'A failed image cannot remain broken in the result.');
    assert.equal(artwork.querySelector('.polaris-format-fallback').hidden, false);
    assert.equal(resultCard.querySelector('.polaris-use-bib').textContent, 'Use BIB 9001 in form');
    assert.equal(resultCard.querySelector('.polaris-use-bib').disabled, true);
    lookup.close();

    const editor = {
      bib: makeControl(''),
      title: makeControl('Patron Title'),
      author: makeControl('A. Writer'),
      identifier: makeControl('9781111111111'),
      publication: makeControl('Library backlist'),
      format: makeControl('book')
    };
    let verified;
    lookup.open({
      requestId: '9007199254740993',
      libraryOrgId: 2,
      mode: 'title',
      query: 'Catalog Title',
      isCurrent: () => true,
      canApply: true,
      apply: (selected, detail) => {
        applyPolarisResultToControls(selected, editor);
        verified = { requestId: '9007199254740993', bibId: selected.bibId, selected, detail };
      }
    });
    document.querySelector('#polaris-form').dispatchEvent(new dom.window.Event('submit', {
      bubbles: true,
      cancelable: true
    }));
    await new Promise(resolve => setTimeout(resolve, 0));
    document.querySelector('#polaris-results button').click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(editor.bib.value, '9001');
    assert.equal(editor.title.value, 'Catalog Title (Patron Title)');
    assert.equal(editor.author.value, 'A. Writer');
    assert.equal(editor.identifier.value, '9781111111111');
    assert.equal(editor.publication.value, 'Library backlist');
    assert.equal(editor.format.value, 'book');
    assert.equal(verified.requestId, '9007199254740993');
    assert.equal(verified.bibId, 9001);
    assert.equal(outgoingBodies.findLast(body => body.mode === 'bib').bibId, 9001);
    assert.strictEqual(verified.detail, verified.selected);
    assert.equal(verified.detail.publication, '2026');
    assert.equal(verified.detail.format, 'Book');
    assert.equal(verified.detail.identifier, '9780000000001');
    assert.equal(verified.detail.title, 'Catalog Title');
    assert.equal(verified.detail.author, 'Alice Writer');
    assert.equal(verified.detail.publisher, 'Exact Catalog Publisher');
    assert.deepEqual(verified.detail.holdingsSummary, exactDetail.holdingsSummary);
    assert.equal(verified.detail.holdingsUnavailable, false);
    assert.equal(verified.detail.patronHasHold, true);
    assert.equal(dialog.open, false);
    lookup.close();

    exactDetail.patronHasHold = null;
    lookup.open({
      requestId: '9007199254740993',
      libraryOrgId: 2,
      mode: 'bib',
      query: '9001',
      isCurrent: () => true,
      canApply: false,
      apply: () => assert.fail('An exact BIB lookup should not be applied in the null-context assertion')
    });
    document.querySelector('#polaris-form').dispatchEvent(new dom.window.Event('submit', {
      bubbles: true,
      cancelable: true
    }));
    await new Promise(resolve => setTimeout(resolve, 0));
    const nullHoldContext = [...document.querySelectorAll('.polaris-result p')]
      .map(paragraph => paragraph.textContent).join(' ');
    assert.doesNotMatch(nullHoldContext, /This patron already has a hold|No existing patron hold was found/);
    lookup.close();

    let completeVerification;
    const pendingVerification = new Promise(resolve => { completeVerification = resolve; });
    let staleRequestIsCurrent = true;
    let staleSelectionApplied = false;
    const staleLookup = createPolarisLookup({
      authorizedJson: async (url, options) => options.body.mode === 'bib'
        ? pendingVerification
        : { ...options.body, hasNextPage: false, hasPreviousPage: false, status: 'found', totalMatches: 1, results: [searchRow] },
      isAbortError: () => false,
      announce: () => {}
    });
    staleLookup.open({
      requestId: '9007199254740994',
      libraryOrgId: 2,
      mode: 'title',
      query: 'Stale verification',
      isCurrent: () => staleRequestIsCurrent,
      canApply: true,
      apply: () => { staleSelectionApplied = true; }
    });
    document.querySelector('#polaris-form').dispatchEvent(new dom.window.Event('submit', {
      bubbles: true,
      cancelable: true
    }));
    await new Promise(resolve => setTimeout(resolve, 0));
    document.querySelector('#polaris-results button').click();
    staleRequestIsCurrent = false;
    staleLookup.close();
    completeVerification(exactDetail);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(staleSelectionApplied, false);
    assert.equal(dialog.open, false);

    console.log('Staff research link contracts passed');
  } finally {
    dom.window.close();
    delete global.document;
    delete global.window;
    fs.rmSync(temporary, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
