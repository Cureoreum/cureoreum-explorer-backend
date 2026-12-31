// staking.js — staking-reward calculations for the Curecoin explorer.
//
// Who "wins" a stake: in Curecoin PoS every proof-of-stake block contains exactly
// one stake tx that spends a single prior UTXO and pays the winner (input + mint).
// The winner is the address that owns the consumed stake input — equivalently the
// address the stake tx pays. We detect the blocks an address won by matching that
// address's NET value change in each tx (outputs - inputs, taken from address_txs,
// which is indexed by address) against the tx's block mint:
//
//     net(address, tx) == block.mint(tx)   &&   block(tx) is proof-of-stake
//
// holds exactly for the stake tx the address won (net = payout - input = mint).
// Ordinary fee/consolidation txs have net = -fee, so they never match. This is the
// same rule proven chain-wide against 1,264,074 PoS blocks (see tools/stake_winners.js).
//
require('dotenv').config();
const db = require("./mongo.js");

// Tolerance for float comparison of net vs mint. Written as an integer ratio to
// avoid a bare scientific-notation literal.
const STAKE_TOL = 1 / 10000;

// Count only blocks whose flag is exactly "proof-of-stake". The chain also carries
// a second PoS flag class, "proof-of-stake stake-modifier" (17,952 blocks, ~98.5k
// CURE minted). The official explorer does NOT fold that class into its "Staked"
// figure, so we exclude it too for parity — otherwise people comparing the two get a
// ~36 CURE / ~26-tx discrepancy for stake-heavy addresses like BMsj5ec…
// (verified: BMsj has 26 stake-modifier wins totalling 36.372 CURE).
function isPoS(flags) {
    return flags === "proof-of-stake";
}

// Full staking summary for one address:
//   { address, total_staked, stake_count, recent_stakes: [{height, txid, mint}] }
// total_staked = sum of block.mint over every PoS block the address won.
async function getStakingSummary(address, recentLimit) {
    const limit = (recentLimit == null) ? 20 : recentLimit;
    const database = await db();
    const Addr = database.collection("address_txs");
    const Blocks = database.collection("blocks");

    // 1) Net value change for this address, per tx, aggregated server-side.
    //    value is + for receive rows and - for spend rows, so $sum gives
    //    (outputs - inputs) = the address's net gain in that tx.
    const perTx = await Addr.aggregate([
        { $match: { address: address } },
        { $group: { _id: "$txid", net: { $sum: "$value" }, height: { $first: "$block_height" } } }
    ]).toArray();

    // 2) Fetch the blocks behind those txs; keep the PoS ones (height is indexed).
    const heights = [];
    const seenHeight = new Set();
    for (const d of perTx) {
        if (d.height != null && !seenHeight.has(d.height)) { seenHeight.add(d.height); heights.push(d.height); }
    }
    const blockInfo = new Map(); // height -> { flags, mint }
    for (let i = 0; i < heights.length; i += 1000) {
        const chunk = heights.slice(i, i + 1000);
        const blks = await Blocks.find({ height: { $in: chunk } }, { projection: { height: 1, flags: 1, mint: 1 } }).toArray();
        for (const b of blks) blockInfo.set(b.height, { flags: b.flags, mint: (b.mint != null ? Number(b.mint) : null) });
    }

    // 3) A stake win = PoS block whose mint equals the address's net change in it.
    let total_staked = 0;
    let stake_count = 0;
    const stakes = [];
    for (const d of perTx) {
        const info = blockInfo.get(d.height);
        if (!info || !isPoS(info.flags) || info.mint == null) continue;
        if (Math.abs(d.net - info.mint) < STAKE_TOL) {
            total_staked += info.mint;
            stake_count++;
            stakes.push({ height: d.height, txid: d._id, mint: info.mint });
        }
    }
    stakes.sort(function (a, b) { return b.height - a.height; });

    return {
        address: address,
        total_staked: total_staked,
        stake_count: stake_count,
        recent_stakes: stakes.slice(0, limit)
    };
}

// Total CURE an address has earned from staking (sum of mint over won blocks).
async function getStakedCure(address) {
    const s = await getStakingSummary(address, 0);
    return s.total_staked;
}

module.exports = { getStakedCure, getStakingSummary };