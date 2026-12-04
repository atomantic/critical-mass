'use strict';
// Reference cumulative-P&L series for parity tests. Built from the sell groups
// of deriveRegimeFillGroups (the cycle-pair source), since the client no longer
// derives its own live series (the chart reads the server's pnlPoints).
const toMs = (value) => (typeof value === 'number' ? value : Date.parse(value));

module.exports = function cumulativePnlPoints(history) {
  const sorted = [...(history?.sellGroups || [])].sort((a, b) => {
    const tA = toMs(a.sell?.timestamp || a.sell?.filledAt || a.sell?.placedAt);
    const tB = toMs(b.sell?.timestamp || b.sell?.filledAt || b.sell?.placedAt);
    return tA - tB;
  });
  let cumulative = 0;
  const points = [];
  for (const group of sorted) {
    const sell = group.sell;
    if (!sell) continue;
    const pnl = typeof sell.pnl === 'number' ? sell.pnl : (sell.pnl != null ? Number(sell.pnl) : null);
    if (pnl === null || !Number.isFinite(pnl)) continue;
    cumulative += pnl;
    points.push({ date: new Date(toMs(sell.timestamp || sell.filledAt || sell.placedAt)), pnl, cumulative });
  }
  return points;
};
