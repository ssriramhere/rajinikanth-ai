import { kv } from '@vercel/kv';

/**
 * 76th Birthday Book — wishes for Thalaivar (12 Dec 2026)
 *
 * POST /api/wish   { name, city, lineId, custom? }  -> { success, wish }
 * GET  /api/wish                                    -> { success, count, recent, cities, open }
 * GET  /api/wish?n=37                               -> { success, wish }
 *
 * KV keys
  *   wish:76:count            total wishes (incr)
  *   wish:76:w:{n}            wish object
  *   wish:76:recent           list of recent public wish numbers (newest first, max 50)
  *   wish:76:cities           sorted set city -> wishes
  *   wish:76:review           list of wish numbers with custom text (kept off the public wall until reviewed)
 *   wish:rl:{ip}               per-IP rate limit counter (1 hour)
 */

// The book closes 13 Dec 2026, 6:00 AM IST
export const BOOK_CLOSES_AT = Date.parse('2026-12-13T00:30:00Z');

export const WISH_LINES = [
    'Still the one and only Superstar. Happy birthday Thalaiva!',
    'Style-u, mass-u, 76 years young!',
    'Oru thadava sonna... 100 years vaazhga!',
    'இனிய பிறந்தநாள் வாழ்த்துகள் தலைவா!'
];

const PREFIX = 'wish:76'; // fresh start 11 Dec 2026; earlier test wishes remain under wish:2026:*
const MAX_PER_IP_PER_HOUR = 5;

// Small blocklist for names, cities and custom wishes. Custom wishes also go to manual review before print.
const BLOCKED = [
    'fuck', 'shit', 'bitch', 'bastard', 'asshole', 'pussy', 'cunt', 'slut', 'whore', 'porn',
    'otha', 'oombu', 'punda', 'pundai', 'thevdiya', 'thevidiya', 'koothi', 'baadu', 'loosu koo',
    'madarchod', 'behenchod', 'bhenchod', 'chutiya', 'gandu', 'randi',
    'http', 'www.', '.com'
];

const clean = (s, max) => String(s ?? '')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

const isBlocked = (s) => {
    const t = s.toLowerCase().replace(/[^a-z஀-௿. ]/g, '');
    return BLOCKED.some((w) => t.includes(w));
};

const titleCase = (s) => s.replace(/\b([a-z])/g, (m) => m.toUpperCase());

const slugify = (s) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24);

const publicWish = (w) => w && ({
    n: w.n,
    name: w.name,
    city: w.city,
    text: w.review ? null : w.text,
    slug: w.slug,
    ts: w.ts
});

export default async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', 'https://rajinikanth.ai');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') return res.status(200).end();

    const open = Date.now() < BOOK_CLOSES_AT;

    try {
        if (req.method === 'GET') {
            res.setHeader('Cache-Control', 's-maxage=10, stale-while-revalidate=30');

            if (req.query.n) {
                const n = parseInt(req.query.n, 10);
                if (!Number.isFinite(n) || n < 1) return res.status(400).json({ success: false, error: 'Bad wish number' });
                const w = await kv.get(`${PREFIX}:w:${n}`);
                if (!w) return res.status(404).json({ success: false, error: 'Wish not found' });
                return res.status(200).json({ success: true, wish: publicWish(w), open });
            }

            const [count, recentIds, cityRows] = await Promise.all([
                kv.get(`${PREFIX}:count`),
                kv.lrange(`${PREFIX}:recent`, 0, 19),
                kv.zrange(`${PREFIX}:cities`, 0, 4, { rev: true, withScores: true })
            ]);
            const recent = recentIds && recentIds.length
                ? (await kv.mget(...recentIds.map((n) => `${PREFIX}:w:${n}`))).filter(Boolean).map(publicWish)
                : [];
            const cities = [];
            for (let i = 0; i < (cityRows || []).length; i += 2) {
                cities.push({ city: cityRows[i], wishes: Number(cityRows[i + 1]) });
            }
            return res.status(200).json({
                success: true,
                open,
                closesAt: new Date(BOOK_CLOSES_AT).toISOString(),
                count: Number(count) || 0,
                recent,
                cities
            });
        }

        if (req.method === 'POST') {
            if (!open) return res.status(410).json({ success: false, error: 'The Birthday Book is closed. Thank you for the love!' });

            const ip = String(req.headers['x-forwarded-for'] || 'unknown').split(',')[0].trim();
            const rlKey = `wish:rl:${ip}`;
            const tries = await kv.incr(rlKey);
            if (tries === 1) await kv.expire(rlKey, 3600);
            if (tries > MAX_PER_IP_PER_HOUR) {
                return res.status(429).json({ success: false, error: 'Too many wishes from this network. Try again in an hour.' });
            }

            const body = req.body || {};
            const name = clean(body.name, 30);
            const city = titleCase(clean(body.city, 30).toLowerCase());
            const lineId = Number(body.lineId);
            const custom = clean(body.custom, 120);

            if (!name || !city) return res.status(400).json({ success: false, error: 'Please add your name and city.' });

            let text;
            let review = false;
            if (Number.isInteger(lineId) && lineId >= 0 && lineId < WISH_LINES.length) {
                text = WISH_LINES[lineId];
            } else {
                if (custom.length < 3) return res.status(400).json({ success: false, error: 'Please write your wish.' });
                text = custom;
                review = true;
            }
            if (isBlocked(name) || isBlocked(city) || (review && isBlocked(text))) {
                return res.status(400).json({ success: false, error: 'Please keep it clean — this book goes to Thalaivar!' });
            }

            const n = await kv.incr(`${PREFIX}:count`);
            const base = [slugify(name), slugify(city)].filter(Boolean).join('-');
            const slug = base ? `${base}-${n}` : String(n);
            const wish = { n, name, city, text, review, slug, ts: new Date().toISOString() };

            await kv.set(`${PREFIX}:w:${n}`, wish);
            await kv.zincrby(`${PREFIX}:cities`, 1, city);
            if (review) {
                await kv.lpush(`${PREFIX}:review`, n);
            } else {
                await kv.lpush(`${PREFIX}:recent`, n);
                await kv.ltrim(`${PREFIX}:recent`, 0, 49);
            }

            // The fan sees their own text on their card even while it waits for review
            return res.status(200).json({ success: true, wish: { ...publicWish(wish), text } });
        }

        return res.status(405).json({ success: false, error: 'Method not allowed' });
    } catch (error) {
        console.error('Wish API error:', error);
        return res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' });
    }
}
