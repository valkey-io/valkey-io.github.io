// Site search, including results from the other Valkey sites listed in static/cross-site-search.json.

// Favour exact word matches and longer pages over short pages with similar words.
// Values based on git-scm.com's Pagefind setup.
const RANKING = {
    pageLength: 0.1, termFrequency: 0.1, termSaturation: 2, termSimilarity: 9,
    // Boost pages whose keywords in _data/search.toml match the search. Pagefind boosts
    // title matches by 5 by default.
    metaWeights: { keywords: 10 },
};

// Other sites that don't answer within this are left out.
const LOAD_TIMEOUT_MS = 3000;

// Listed first in the site filter. Set once the list of sites loads.
let thisSiteLabel = null;

document.addEventListener('DOMContentLoaded', function() {
    const slot = document.getElementById('site-search');
    const modalContents = document.getElementById('search-modal-contents');
    // Without a search index, such as under zola serve, there is no search button.
    if (!window.PagefindComponents || !slot || !modalContents) return;

    setUpInstance('default');

    // Not compact, so the button has a visible "Search" label, not only an icon. Pagefind's default
    // label is its lowercase "search" keyboard hint.
    const trigger = document.createElement('pagefind-modal-trigger');
    trigger.setAttribute('placeholder', 'Search');
    keepScrollPositionOnClose(trigger);
    slot.append(trigger);
    // The modal goes on <body>, inside the nav it would be hidden while the mobile menu is closed.
    // The <template> it's built from is never shown, so it can be anywhere.
    document.body.append(createModal(modalContents));

    // Only fetch the other sites' indexes once the visitor uses search.
    let isMergeStarted = false;
    document.addEventListener('focusin', function(event) {
        if (isMergeStarted || !event.target.closest('pagefind-modal')) return;
        isMergeStarted = true;
        startMerge('default');
    });

    const page = document.getElementById('search-page');
    const pageContents = document.getElementById('search-page-contents');
    if (page && pageContents) createSearchPage(page, pageContents);
});

// Sets up a Pagefind instance for the site: the modal uses 'default' and the search page 'page'.
// Configure before creating the instance's elements: the first element to connect creates the
// instance with default settings, and configuration after that is ignored.
function setUpInstance(name) {
    window.PagefindComponents.configureInstance(name, {
        ranking: RANKING,
    });
    const instance = window.PagefindComponents.getInstanceManager().getInstance(name);
    addBreadcrumbsToResults(instance);
    putExactTitleMatchesFirst(instance);
    trackSearches(instance, name === 'page' ? 'page' : 'modal');
    return instance;
}

// Pushes each search to Google Tag Manager's data layer as a "search" event: the query
// (search_term), how many results match it (search_results, 0 for a miss), and where it was
// searched (search_location, "modal" or "page"). Pagefind's results come after <pagefind-input>'s
// debounce, so this counts searches once typing pauses rather than every key, and the same query
// isn't counted twice in a row.
//
// Pagefind matches loosely, so even a made-up word returns a few results, scoring about 0.001.
// Only results scoring at least MIN_MATCH_SCORE count as matches. Real searches, typos included,
// score 2 or more, so a search whose results all score below it is a miss.
//
// The site loads Google Analytics through the Linux Foundation's Tag Manager container, so the
// event only reaches Analytics through a Custom Event trigger for "search" and a GA4 event tag set
// up there. Analytics runs only if the visitor's consent allows it, through the site's consent
// manager. Queries that look like an email address aren't sent, since search boxes sometimes get
// personal details pasted into them.
const MIN_MATCH_SCORE = 0.1;
const MAX_TRACKED_SEARCH_LENGTH = 100;
const EMAIL_PATTERN = /[^\s@]+@[^\s@]+\.[^\s@]+/;

function trackSearches(instance, location) {
    let lastTrackedTerm = null;
    instance.on('results', function(searchResult) {
        const term = (instance.searchTerm || '').trim();
        if (!term || term === lastTrackedTerm || EMAIL_PATTERN.test(term)) return;
        lastTrackedTerm = term;
        window.dataLayer = window.dataLayer || [];
        window.dataLayer.push({
            event: 'search',
            search_term: term.slice(0, MAX_TRACKED_SEARCH_LENGTH),
            search_results: searchResult.results.filter(function(result) { return result.score >= MIN_MATCH_SCORE; }).length,
            search_location: location,
        });
    });
}

// The search page, templates/search.html. /search/?q=<query> searches for <query>, and q follows
// what's typed, so the address can be shared. Pagefind's search event comes after <pagefind-input>
// stops for its debounce, so the address changes once typing pauses, not on every key.
// replaceState keeps Back going to the previous page, rather than through each search.
function createSearchPage(container, contents) {
    const instance = setUpInstance('page');
    container.append(contents.content.cloneNode(true));
    container.querySelector('pagefind-summary').before(createSiteFilter(instance));
    startMerge('page');

    instance.on('search', function(term) {
        const url = new URL(window.location.href);
        if (term) url.searchParams.set('q', term);
        else url.searchParams.delete('q');
        if (url.href !== window.location.href) window.history.replaceState(window.history.state, '', url);
    });

    const query = new URLSearchParams(window.location.search).get('q');
    if (query) instance.triggerSearch(query);
}

// Each page's breadcrumb is a filter rather than metadata, since Pagefind searches metadata and
// breadcrumbs shouldn't change the results. The result template only sees metadata, so this copies
// each result's breadcrumb there when its data loads.
function addBreadcrumbsToResults(instance) {
    instance.on('results', function(searchResult) {
        for (const result of searchResult.results) {
            const loadData = result.data;
            result.data = async function() {
                const data = await loadData();
                data.meta.breadcrumb = data.filters.breadcrumb?.[0];
                return data;
            };
        }
    });
}

// Pages titled exactly what was searched go first, ahead of Pagefind's ranking. Failing that, pages
// titled its plural do.
//
// The Component UI has no public hook for changing results, so this wraps the search function of
// its private Pagefind instance, which exists once the instance has loaded. A Pagefind upgrade can
// rename __load__ or __pagefind__. build/check-search-ranking.py fails if it does: without __load__
// the site has no search button, and without __pagefind__ exact titles stop going first.
function putExactTitleMatchesFirst(instance) {
    const load = instance.__load__.bind(instance);
    instance.__load__ = async function() {
        await load();
        const pagefind = instance.__pagefind__;
        if (!pagefind || pagefind.isExactTitleWrapped) return;
        pagefind.isExactTitleWrapped = true;

        const search = pagefind.search.bind(pagefind);
        pagefind.search = async function(typedTerm, options) {
            // Replace hyphens with spaces for hyphenated queries.
            const term = typedTerm?.replace(/-/g, ' ');
            if (!term) return search(typedTerm, options);
            const exactTitle = term.trim().toLowerCase().replace(/\s+/g, ' ');
            // Titles keep their hyphens, such as CLIENT NO-EVICT, so match the title as typed too.
            const typedTitle = typedTerm.trim().toLowerCase().replace(/\s+/g, ' ');
            // With no term, a search returns every page the filter matches.
            const searchTitles = function(titles) {
                return search(null, { ...options, filters: { ...options.filters, exact_title: titles } });
            };
            const [result, typedMatches] = await Promise.all([search(term, options), searchTitles({ any: [typedTitle, exactTitle] })]);
            const exactMatches = typedMatches.results.length
                ? typedMatches
                : await searchTitles({ any: [exactTitle + 's', exactTitle + 'es'] });

            // Pages sharing the title all go first, in Pagefind's order.
            const exactIds = new Set(exactMatches.results.map(function(match) { return match.id; }));
            const isExactMatch = function(match) { return exactIds.has(match.id); };
            const others = result.results.filter(function(match) { return !isExactMatch(match); });
            return { ...result, results: result.results.filter(isExactMatch).concat(others) };
        };
    };
}

// When the modal closes, Pagefind focuses the search button, which scrolls it into view. The header
// isn't sticky, so closing search from further down a page jumped back to the top. This makes that
// focus not scroll, as the browser does when it returns focus from a closed dialog.
//
// The Component UI has no option for this, so this wraps the button's private close handler,
// handleModalClose in pagefind-modal-trigger.ts, and changes only the focus it does.
//
// Temporary: Pagefind has a fix in progress (https://github.com/Pagefind/pagefind/issues/1448,
// https://github.com/Pagefind/pagefind/pull/1453). Once a Pagefind release includes it, upgrade to it
// and remove this function and its call. Until then, if a Pagefind upgrade renames the handler, this
// does nothing and the jump comes back. No check covers this, so close search from down a page to
// test it.
function keepScrollPositionOnClose(trigger) {
    const handleModalClose = trigger.handleModalClose;
    if (typeof handleModalClose !== 'function') return;
    trigger.handleModalClose = function() {
        const button = this.buttonEl;
        if (!button) return handleModalClose.call(this);
        button.focus = function(options) {
            HTMLElement.prototype.focus.call(this, { ...options, preventScroll: true });
        };
        try {
            return handleModalClose.call(this);
        } finally {
            delete button.focus;
        }
    };
}

// The modal's contents are in templates/includes/search-modal.html, in a <template> so the Pagefind
// elements stay inactive until the modal has moved them into its dialog.
function createModal(contents) {
    const modal = document.createElement('pagefind-modal');
    modal.append(contents.content.cloneNode(true));
    const instance = window.PagefindComponents.getInstanceManager().getInstance('default');
    modal.querySelector('pagefind-summary').before(createSiteFilter(instance));
    return modal;
}

// A pill per site, plus "All sites", with one picked at a time. Each result's site is shown by
// templates/includes/search-result.html.
function createSiteFilter(instance) {
    const bar = document.createElement('div');
    bar.className = 'search-site-filter';
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', 'Filter by site');
    bar.hidden = true;

    const ALL_SITES = '';
    const pills = {};
    let pickedSite = ALL_SITES;
    let counts = {};

    function createPill(site, name) {
        const count = document.createElement('span');
        count.className = 'search-site-filter-count';
        const pill = document.createElement('button');
        pill.type = 'button';
        pill.append(name, count);
        pill.addEventListener('click', function() {
            pickedSite = site;
            instance.triggerFilter('site', site === ALL_SITES ? [] : [site]);
            draw();
        });
        return pill;
    }

    // Updated in place, so a focused pill keeps focus when the counts change.
    function draw() {
        const sites = Object.keys(counts).sort(function(a, b) {
            const thisSiteFirst = (b === thisSiteLabel) - (a === thisSiteLabel);
            return thisSiteFirst || a.localeCompare(b);
        });
        bar.hidden = sites.length < 2 || !(instance.searchTerm || '').trim();

        const shown = [ALL_SITES].concat(sites);
        for (const site of shown) {
            pills[site] = pills[site] || createPill(site, site === ALL_SITES ? 'All sites' : site);
        }
        const isOrderChanged = shown.some(function(site, i) { return bar.children[i] !== pills[site]; });
        if (isOrderChanged) bar.replaceChildren(...shown.map(function(site) { return pills[site]; }));

        const total = sites.reduce(function(sum, site) { return sum + counts[site]; }, 0);
        for (const site of shown) {
            pills[site].setAttribute('aria-pressed', String(site === pickedSite));
            pills[site].lastChild.textContent = String(site === ALL_SITES ? total : counts[site]);
        }
    }

    // `total` ignores the picked site, so the other sites keep their counts.
    instance.on('filters', function(filters) {
        counts = (filters.total && filters.total.site) || {};
        draw();
    });
    instance.on('search', draw);
    return bar;
}

// Merging an index that doesn't load breaks every search (Pagefind issue #887), so each is checked
// first. Returns its Pagefind minor version, or null.
async function probeIndexVersion(bundlePath) {
    try {
        const signal = AbortSignal.timeout(LOAD_TIMEOUT_MS);
        // Skips caches, as Pagefind does, so this checks the same deploy Pagefind will load.
        const entry = await (await fetch(bundlePath + 'pagefind-entry.json?ts=' + Date.now(), { signal })).json();
        const language = Object.values(entry.languages)[0];
        const meta = await fetch(bundlePath + 'pagefind.' + language.hash + '.pf_meta', { signal });
        if (!meta.ok) return null;
        // fetch() returns once the headers arrive, so read the body too: Pagefind waits for all of
        // it before any search can finish, so one that stalls would block every search.
        await meta.arrayBuffer();
        return entry.version.split('.').slice(0, 2).join('.');
    } catch {
        return null;
    }
}

function startMerge(name) {
    mergeOtherSites(window.PagefindComponents.getInstanceManager().getInstance(name)).catch(function(error) {
        console.warn('Search: merging the other sites failed', error);
    });
}

async function mergeOtherSites(instance) {
    await instance.triggerLoad();
    const [ownVersion, sites] = await Promise.all([
        probeIndexVersion('/pagefind/'),
        fetch('/cross-site-search.json').then(function(response) { return response.json(); }),
    ]);
    if (!ownVersion) {
        console.warn("Search: this site's index didn't load, so not merging the other sites");
        return;
    }
    thisSiteLabel = sites.label;

    await Promise.all(sites.otherSites.map(async function(index) {
        // Pagefind only merges indexes built with its own minor version, so each site publishes a
        // copy of its index for each version.
        const bundle = index + 'v' + ownVersion + '/';
        if ((await probeIndexVersion(bundle)) !== ownVersion) {
            console.warn('Search: leaving out ' + index + ', which has no copy for Pagefind ' + ownVersion + " or didn't load in time");
            return;
        }
        // The Component UI has no public way to merge an index after it loads, so this uses its
        // private Pagefind instance. Merged indexes don't inherit the instance's ranking.
        await instance.__pagefind__.mergeIndex(bundle, { ranking: RANKING, indexWeight: sites.otherSitesIndexWeight });
        // Without this, the site filter leaves this site out until the search box is cleared.
        await instance.__pagefind__.filters();
        // Pagefind doesn't redo a search that finished before this merge.
        instance.triggerSearch(instance.searchTerm);
    }));
}
