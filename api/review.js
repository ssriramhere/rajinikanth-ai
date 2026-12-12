import { kv } from '@vercel/kv';
import crypto from 'crypto';
import { WISH_LINES } from './wish.js';

/**
 * Private review of Birthday Book wishes. Requires the REVIEW_PASSWORD environment variable in Vercel,
 * sent by the review page in the x-review-password header.
 *
 * GET  /api/review?status=pending|approved|rejected|all  -> { success, counts, wishes }
 * POST /api/review { n, action: 'approve' | 'reject' }   -> { success, wish }
 */

const PREFIX = 'wish:76';

const passwordOk = (given) => {
    const expected = process.env.REVIEW_PASSWORD || '';
    if (!expected || !given) return false;
    const a = crypto.createHash('sha256').update(String(given)).digest();
    const b = crypto.createHash('sha256').update(expected).digest();
    return crypto.timingSafeEqual(a, b);
};

const statusOf = (w) => (w.rejected ? 'rejected' : w.review ? 'pending' : 'approved');

const shape = (w) => ({
    n: w.n,
    name: w.name,
    city: w.city,
    text: w.text,
    ts: w.ts,
    status: statusOf(w),
    autoApproved: !!w.autoApproved && statusOf(w) === 'approved',
    written: !WISH_LINES.includes(w.text)
});

const loadAll = async () => {
    const count = Number(await kv.get(`${PREFIX}:count`)) || 0;
    const out = [];
    for (let start = 1; start <= count; start += 100) {
        const keys = [];
        for (let n = start; n < Math.min(start + 100, count + 1); n++) keys.push(`${PREFIX}:w:${n}`);
        const rows = await kv.mget(...keys);
        rows.forEach((w) => { if (w) out.push(w); });
    }
    return out;
};

export default async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex');

    if (!process.env.REVIEW_PASSWORD) {
        return res.status(503).json({ success: false, error: 'Review is not set up yet: add REVIEW_PASSWORD in Vercel.' });
    }
    if (!passwordOk(req.headers['x-review-password'])) {
        return res.status(401).json({ success: false, error: 'Wrong password.' });
    }

    try {
        if (req.method === 'GET') {
            const all = await loadAll();
            const counts = { pending: 0, approved: 0, rejected: 0, all: all.length };
            all.forEach((w) => { counts[statusOf(w)] += 1; });
            const status = ['pending', 'approved', 'rejected', 'all'].includes(req.query.status) ? req.query.status : 'pending';
            const wishes = all
                .filter((w) => status === 'all' || statusOf(w) === status)
                .sort((x, y) => y.n - x.n)
                .map(shape);
            return res.status(200).json({ success: true, counts, wishes });
        }

        if (req.method === 'POST') {
            const { n, action } = req.body || {};
            const num = parseInt(n, 10);
            if (!Number.isFinite(num) || !['approve', 'reject'].includes(action)) {
                return res.status(400).json({ success: false, error: 'Bad request.' });
            }
            const key = `${PREFIX}:w:${num}`;
            const w = await kv.get(key);
            if (!w) return res.status(404).json({ success: false, error: 'Wish not found.' });

            await kv.lrem(`${PREFIX}:review`, 0, num);
            await kv.lrem(`${PREFIX}:rejected`, 0, num);
            await kv.lrem(`${PREFIX}:recent`, 0, num);

            if (action === 'approve') {
                w.review = false;
                w.rejected = false;
                w.autoApproved = false;
                w.approvedAt = new Date().toISOString();
                await kv.set(key, w);
                await kv.lpush(`${PREFIX}:recent`, num);
                await kv.ltrim(`${PREFIX}:recent`, 0, 49);
            } else {
                w.review = false;
                w.rejected = true;
                w.rejectedAt = new Date().toISOString();
                await kv.set(key, w);
                await kv.lpush(`${PREFIX}:rejected`, num);
            }
            return res.status(200).json({ success: true, wish: shape(w) });
        }

        return res.status(405).json({ success: false, error: 'Method not allowed' });
    } catch (error) {
        console.error('Review API error:', error);
        return res.status(500).json({ success: false, error: 'Something went wrong.' });
    }
}
