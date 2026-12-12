const GOODREADS_USER_ID = '169945300';
const SHELVES = ['currently-reading', 'read', 'to-read'];

async function fetchWithTimeout(url, options, timeout = 10000) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeout);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal
    });
    clearTimeout(timeoutId);
    return response;
  } catch (error) {
    clearTimeout(timeoutId);
    throw error;
  }
}

const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function fetchWithRetries(url, options) {
  const timeouts = [3000, 5000, 8000];
  let lastError;

  for (let i = 0; i < timeouts.length; i++) {
    try {
      const response = await fetchWithTimeout(url, options, timeouts[i]);
      if (!response.ok) {
        throw new Error(`Failed to fetch: ${response.status}`);
      }
      return response;
    } catch (error) {
      lastError = error;
      if (error.name !== 'AbortError') break;
      if (i < timeouts.length - 1) await wait(500);
    }
  }

  throw lastError;
}

// Goodreads retired its shelf RSS feeds (list_rss now 404s for every user),
// so read the public shelf widget instead. It returns a JS snippet that
// assigns the shelf's HTML to `widget_code`; at most 100 books per shelf.
const WIDGET_LIMIT = 100;

function decodeEntities(text) {
  return text
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function extractWidgetHtml(js) {
  const match = js.match(/widget_code\s*=\s*'((?:\\[\s\S]|[^'\\])*)'/);
  if (!match) throw new Error('Unexpected Goodreads widget response');
  return match[1]
    .replace(/\\n/g, '\n')
    .replace(/\\(["'\/\\])/g, '$1');
}

function parseBooksFromWidget(js) {
  const html = extractWidgetHtml(js);
  const books = [];

  // Each book is a gr_custom_each_container_<id> block.
  const blocks = html.split(/<div class="gr_custom_each_container_[^"]*">/).slice(1);

  for (const block of blocks) {
    const titleMatch = block.match(
      /class="gr_custom_title_[^"]*">\s*<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/
    );
    if (!titleMatch) continue;

    const authorMatch = block.match(
      /class="gr_custom_author_[^"]*">[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/
    );
    const coverMatch = block.match(/\/books\/\d+[a-z]?\/(\d+)\./);

    const link = decodeEntities(titleMatch[1]).split('?')[0];
    const title = decodeEntities(titleMatch[2]).trim();

    if (title) {
      books.push({
        title,
        author: authorMatch ? decodeEntities(authorMatch[1]).replace(/\s+/g, ' ').trim() : '',
        link,
        rating: (block.match(/star_active\.png/g) || []).length,
        bookId: coverMatch ? coverMatch[1] : link.split('/').pop()
      });
    }
  }

  return books;
}

async function fetchShelf(shelf, index) {
  const params = new URLSearchParams({
    shelf,
    num_books: String(WIDGET_LIMIT),
    sort: shelf === 'read' ? 'date_read' : 'date_added',
    order: 'd',
    show_author: '1',
    show_rating: '1',
    show_title: '1',
    // Goodreads caches the widget by widget_id, so each shelf needs its own.
    widget_id: String(index + 1)
  });
  const url = `https://www.goodreads.com/review/custom_widget/${GOODREADS_USER_ID}?${params}`;
  const response = await fetchWithRetries(url, {
    headers: { 'Accept': 'text/javascript' }
  });
  const js = await response.text();
  return parseBooksFromWidget(js);
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  try {
    const results = await Promise.allSettled(
      SHELVES.map((shelf, i) => fetchShelf(shelf, i))
    );

    // Don't cache an empty bookshelf as a success when Goodreads is unreachable.
    if (results.every(result => result.status === 'rejected')) {
      throw results[0].reason;
    }

    const shelves = {};
    SHELVES.forEach((shelf, i) => {
      shelves[shelf] = results[i].status === 'fulfilled' ? results[i].value : [];
    });

    res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate=86400');

    return res.status(200).json({
      shelves,
      success: true
    });
  } catch (error) {
    console.error('Failed to fetch books:', error);
    res.setHeader('Cache-Control', 'no-store');

    return res.status(500).json({
      shelves: { 'currently-reading': [], 'read': [], 'to-read': [] },
      success: false,
      error: 'Failed to fetch books from Goodreads'
    });
  }
}
