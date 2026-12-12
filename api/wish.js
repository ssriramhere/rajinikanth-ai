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

// The book closes at the end of 13 Dec 2026 IST (midnight IST = 18:30 UTC); extended from 6 AM IST for fans abroad
export const BOOK_CLOSES_AT = Date.parse('2026-12-13T18:30:00Z');

export const WISH_LINES = [
    'Still the one and only Superstar. Happy birthday Thalaiva!',
    'Style-u, mass-u, 76 years young!',
    'Oru thadava sonna... 100 years vaazhga!',
    'இனிய பிறந்தநாள் வாழ்த்துகள் தலைவா!'
];

const PREFIX = 'wish:76'; // fresh start 11 Dec 2026; earlier test wishes remain under wish:2026:*
const MAX_PER_IP_PER_HOUR = 5;

// Profanity filter for names, cities and custom wishes. Custom wishes also go to manual review before print.
// WORDS match as whole words (so "Essex" or "Scunthorpe" are fine); STRINGS match anywhere, even when the
// writer hides them with spaces, dots or digits ("f.u.c.k", "b1tch", "p u n d a i").
const WORDS = [
    'ass', 'arse', 'shit', 'fuk', 'asshole', 'cunt', 'dick', 'cock', 'slut', 'sex', 'sexy', 'nude', 'boobs', 'tits',
    'otha', 'oombu', 'omba', 'koothi', 'sunni', 'baadu', 'gommala', 'loosu', 'naaye', 'paradesi',
    'gandu', 'randi', 'lavda', 'lauda', 'chod', 'kutta', 'kamina', 'saala',
    'nigger', 'nigga', 'faggot'
];
const STRINGS = [
    'fuck', 'shithead', 'bullshit', 'bitch', 'bastard', 'pussy', 'whore', 'porn', 'xxx', 'motherf', 'dickhead',
    'pundai', 'punda', 'thevdiya', 'thevidiya', 'thevadiya', 'oththa', 'ommala',
    'madarchod', 'maderchod', 'behenchod', 'bhenchod', 'benchod', 'chutiya', 'chutiye', 'bhosdi',
    'http', 'www', 'dotcom',
    // Tamil script
    'புண்டை', 'தேவடியா', 'தேவிடியா', 'ஓத்த', 'ஓம்பு', 'சுன்னி', 'கூதி', 'ஒம்மால',
    // Devanagari
    'मादरचोद', 'बहनचोद', 'भेनचोद', 'चूतिया', 'भोसडी', 'रंडी'
];
const LEET = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '@': 'a', '$': 's', '!': 'i' };

const isBlocked = (s) => {
    const lower = s.toLowerCase().normalize('NFC');
    const leet = lower.replace(/[0134578@$!]/g, (c) => LEET[c]);
    // whole words, with punctuation turned into spaces
    const words = new Set(leet.split(/[^a-z\u0B80-\u0BFF\u0900-\u097F]+/).filter(Boolean));
    if (WORDS.some((w) => words.has(w))) return true;
    // everything squashed together, repeated letters collapsed ("fuuuck" -> "fuck")
    const squashed = leet.replace(/[^a-z\u0B80-\u0BFF\u0900-\u097F]/g, '');
    const collapsed = squashed.replace(/(.)\1+/g, '$1');
    return STRINGS.some((w) => {
        const cw = w.replace(/(.)\1+/g, '$1');
        return squashed.includes(w) || (cw.length >= 3 && collapsed.includes(cw));
    });
};

const clean = (s, max) => String(s ?? '')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

const titleCase = (s) => s.replace(/\b([a-z])/g, (m) => m.toUpperCase());

const slugify = (s) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24);

const publicWish = (w) => w && ({
    n: w.n,
    name: w.name,
    city: w.city,
    text: (w.review || w.rejected) ? null : w.text,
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
            let review = false; // stays false: written wishes that pass the filter now go straight to the wall
            let written = false;
            if (Number.isInteger(lineId) && lineId >= 0 && lineId < WISH_LINES.length) {
                text = WISH_LINES[lineId];
            } else {
                if (custom.length < 3) return res.status(400).json({ success: false, error: 'Please write your wish.' });
                text = custom;
                written = true;
            }
            if (isBlocked(name) || isBlocked(city) || (written && isBlocked(text))) {
                return res.status(400).json({ success: false, error: 'Please keep it clean — this book goes to Thalaivar!' });
            }

            const n = await kv.incr(`${PREFIX}:count`);
            const base = [slugify(name), slugify(city)].filter(Boolean).join('-');
            const slug = base ? `${base}-${n}` : String(n);
            // Written wishes that pass the filter are auto-approved; the review page marks them so they can be checked later
            const wish = { n, name, city, text, review, autoApproved: written, slug, ts: new Date().toISOString() };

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
