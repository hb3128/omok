const firebaseVersion = "12.7.0";
const sdk = `https://www.gstatic.com/firebasejs/${firebaseVersion}`;
const opposite = { win: "loss", loss: "win" };
const recentMatchLimit = 10;
export const RANK_MIN_GAMES = 10;
const INITIAL_RATING = 1200;
const ELO_K = 24;

function resultMatches(report, peer) {
  return peer?.opponentUid === report.authorUid && peer.outcome === opposite[report.outcome];
}

function rankRoundFromReports(report, peer) {
  if (!report?.finishedAt || !peer?.finishedAt || !resultMatches(report, peer)) return null;
  const [winner, loser] = report.outcome === "win" ? [report, peer] : [peer, report];
  return {
    winnerUid: winner.authorUid, loserUid: loser.authorUid,
    winnerNick: loser.opponentNick, loserNick: winner.opponentNick,
    playedAt: winner.finishedAt.toMillis() >= loser.finishedAt.toMillis() ? winner.finishedAt : loser.finishedAt,
  };
}

export function summarizeRanking(rounds) {
  const players = new Map();
  const seenRounds = new Set();
  const ordered = [...rounds].sort((a, b) => a.playedAt - b.playedAt || a.roundId.localeCompare(b.roundId));
  function player(uid) {
    if (!players.has(uid)) players.set(uid, { uid, rating: INITIAL_RATING, wins: 0, losses: 0 });
    return players.get(uid);
  }

  for (const round of ordered) {
    if (seenRounds.has(round.roundId) || round.winnerUid === round.loserUid) continue;
    seenRounds.add(round.roundId);
    const winner = player(round.winnerUid);
    const loser = player(round.loserUid);
    const expected = 1 / (1 + 10 ** ((loser.rating - winner.rating) / 400));
    const points = Math.round(ELO_K * (1 - expected));
    winner.rating += points;
    loser.rating -= points;
    winner.wins++;
    loser.losses++;
    winner.nickname = round.winnerNick;
    loser.nickname = round.loserNick;
  }

  const eligible = [...players.values()]
    .filter((entry) => entry.wins + entry.losses >= RANK_MIN_GAMES)
    .sort((a, b) => b.rating - a.rating || a.nickname.localeCompare(b.nickname, "ko") || a.uid.localeCompare(b.uid));
  const ranked = eligible.map((entry, index) => {
    if (!index || eligible[index - 1].rating !== entry.rating) entry.rank = index + 1;
    else entry.rank = eligible[index - 1].rank;
    return entry;
  });
  return { ranked, players };
}

export function summarizeRecords(ownReports, peerReports) {
  const reportsByRound = new Map(peerReports.map((report) => [
    `${report.roundId}_${report.authorUid}`, report,
  ]));
  const totals = { win: 0, loss: 0 };
  const confirmed = [];
  const rankRounds = [];

  const matches = [];
  for (const report of ownReports) {
    if (report.outcome !== "win" && report.outcome !== "loss") continue;
    const peer = reportsByRound.get(`${report.roundId}_${report.opponentUid}`);
    const matchesPeer = resultMatches(report, peer);
    if (matchesPeer) {
      totals[report.outcome] += 1;
      confirmed.push(report);
      const round = rankRoundFromReports(report, peer);
      if (round) rankRounds.push({ roundId: report.roundId, data: round });
    }
    matches.push({
      opponentNick: report.opponentNick,
      outcome: matchesPeer ? report.outcome : "pending",
      finishedAt: report.finishedAt.toMillis(),
    });
  }

  matches.sort((first, second) => second.finishedAt - first.finishedAt);
  return { totals, recent: matches.slice(0, recentMatchLimit), confirmed, rankRounds };
}

export async function connectAccounts(config) {
  const [appSdk, authSdk, dbSdk] = await Promise.all([
    import(`${sdk}/firebase-app.js`),
    import(`${sdk}/firebase-auth.js`),
    import(`${sdk}/firebase-firestore.js`),
  ]);
  const app = appSdk.initializeApp(config);
  const auth = authSdk.getAuth(app);
  const db = dbSdk.getFirestore(app);
  const reports = dbSdk.collection(db, "omokMatchReports");
  const rankRounds = dbSdk.collection(db, "omokRankRounds");
  const knownRankRounds = new Set();
  const profileDoc = (uid) => dbSdk.doc(db, "omokProfileStats", uid);

  async function countProfileRound({ roundId, authorUid, outcome }) {
    if (auth.currentUser?.uid !== authorUid) return;
    const profile = profileDoc(authorUid);
    const round = dbSdk.doc(profile, "countedRounds", roundId);
    await dbSdk.runTransaction(db, async (transaction) => {
      if ((await transaction.get(round)).exists()) return;
      const totals = (await transaction.get(profile)).data() ?? { win: 0, loss: 0 };
      transaction.set(round, { outcome });
      transaction.set(profile, { ...totals, [outcome]: totals[outcome] + 1, lastRoundId: roundId });
    });
  }

  async function syncProfile(uid, confirmed) {
    if (!confirmed.length || auth.currentUser?.uid !== uid) return;
    const profile = profileDoc(uid);
    const totals = (await dbSdk.getDocFromServer(profile)).data();
    if (totals && totals.win + totals.loss >= confirmed.length) return;
    const settled = await dbSdk.getDocsFromServer(dbSdk.collection(profile, "countedRounds"));
    const counted = new Set(settled.docs.map((doc) => doc.id));
    for (const report of confirmed) {
      if (!counted.has(report.roundId)) await countProfileRound(report);
    }
  }

  async function syncRankRound(roundId, rankRound) {
    if (!rankRound || knownRankRounds.has(roundId)) return;
    const currentUid = auth.currentUser?.uid;
    if (currentUid !== rankRound.winnerUid && currentUid !== rankRound.loserUid) return;
    const round = dbSdk.doc(rankRounds, roundId);
    await dbSdk.runTransaction(db, async (transaction) => {
      if (!(await transaction.get(round)).exists()) transaction.set(round, rankRound);
    });
    knownRankRounds.add(roundId);
  }

  async function syncRankRounds(entries) {
    for (let offset = 0; offset < entries.length; offset += 8) {
      await Promise.all(entries.slice(offset, offset + 8).map(({ roundId, data }) => syncRankRound(roundId, data)));
    }
  }

  function waitForPeerResult(report) {
    const peerReport = dbSdk.query(reports,
      dbSdk.where("opponentUid", "==", report.authorUid),
      dbSdk.where("roundId", "==", report.roundId),
    );
    const unsubscribe = dbSdk.onSnapshot(peerReport, (snapshot) => {
      const peer = snapshot.docs.map((doc) => doc.data()).find((entry) => entry.authorUid === report.opponentUid);
      if (!peer) return;
      stop();
      if (resultMatches(report, peer)) {
        countProfileRound(report).catch(logProfileSyncError);
        dbSdk.getDocFromServer(dbSdk.doc(reports, `${report.roundId}_${report.authorUid}`))
          .then((own) => syncRankRound(report.roundId, rankRoundFromReports(own.data(), peer)))
          .catch(logRankSyncError);
      }
    }, (error) => {
      stop();
      logProfileSyncError(error);
    });
    const timeout = setTimeout(stop, 30_000);
    function stop() {
      clearTimeout(timeout);
      unsubscribe();
    }
  }

  function logProfileSyncError(error) {
    console.error("Profile stats could not be updated", error);
  }

  function logRankSyncError(error) {
    console.error("Ranked results could not be updated", error);
  }

  function readRankRounds(snapshot) {
    return snapshot.docs.map((doc) => {
      knownRankRounds.add(doc.id);
      const data = doc.data();
      return { ...data, roundId: doc.id, playedAt: data.playedAt.toMillis() };
    });
  }

  return {
    observeUser: (callback) => authSdk.onAuthStateChanged(auth, callback),
    signIn: () => authSdk.signInWithPopup(auth, new authSdk.GoogleAuthProvider()),
    signOut: () => authSdk.signOut(auth),
    observeRankRounds(onResults, onError) {
      return dbSdk.onSnapshot(rankRounds, (snapshot) => onResults(readRankRounds(snapshot)), onError);
    },
    async loadRankRounds() {
      return readRankRounds(await dbSdk.getDocsFromServer(rankRounds));
    },
    async reportResult(report) {
      await dbSdk.setDoc(dbSdk.doc(reports, `${report.roundId}_${report.authorUid}`), {
        ...report, finishedAt: dbSdk.serverTimestamp(),
      });
      if (report.outcome === "win" || report.outcome === "loss") waitForPeerResult(report);
    },
    async loadRecords(uid) {
      const [own, peer] = await Promise.all(["authorUid", "opponentUid"].map((field) => (
        dbSdk.getDocsFromServer(dbSdk.query(reports, dbSdk.where(field, "==", uid)))
      )));
      const ownReports = own.docs.map((doc) => doc.data({ serverTimestamps: "estimate" }));
      const { totals, recent, confirmed, rankRounds } = summarizeRecords(ownReports, peer.docs.map((doc) => doc.data()));
      syncProfile(uid, confirmed).catch(logProfileSyncError);
      syncRankRounds(rankRounds).catch(logRankSyncError);
      return { totals, recent };
    },
    async loadProfile(uid) {
      const stats = (await dbSdk.getDocFromServer(profileDoc(uid))).data();
      return { win: stats?.win ?? 0, loss: stats?.loss ?? 0 };
    },
  };
}
