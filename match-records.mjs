const firebaseVersion = "12.7.0";
const sdk = `https://www.gstatic.com/firebasejs/${firebaseVersion}`;
const opposite = { win: "loss", loss: "win" };
const recentMatchLimit = 10;

function resultMatches(report, peer) {
  return peer?.opponentUid === report.authorUid && peer.outcome === opposite[report.outcome];
}

export function summarizeRecords(ownReports, peerReports) {
  const reportsByRound = new Map(peerReports.map((report) => [
    `${report.roundId}_${report.authorUid}`, report,
  ]));
  const totals = { win: 0, loss: 0 };
  const confirmed = [];

  const matches = [];
  for (const report of ownReports) {
    if (report.outcome !== "win" && report.outcome !== "loss") continue;
    const peer = reportsByRound.get(`${report.roundId}_${report.opponentUid}`);
    const matchesPeer = resultMatches(report, peer);
    if (matchesPeer) {
      totals[report.outcome] += 1;
      confirmed.push(report);
    }
    matches.push({
      opponentNick: report.opponentNick,
      outcome: matchesPeer ? report.outcome : "pending",
      finishedAt: report.finishedAt.toMillis(),
    });
  }

  matches.sort((first, second) => second.finishedAt - first.finishedAt);
  return { totals, recent: matches.slice(0, recentMatchLimit), confirmed };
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

  function waitForPeerResult(report) {
    const peerReport = dbSdk.query(reports,
      dbSdk.where("opponentUid", "==", report.authorUid),
      dbSdk.where("roundId", "==", report.roundId),
    );
    const unsubscribe = dbSdk.onSnapshot(peerReport, (snapshot) => {
      const peer = snapshot.docs.map((doc) => doc.data()).find((entry) => entry.authorUid === report.opponentUid);
      if (!peer) return;
      stop();
      if (resultMatches(report, peer)) countProfileRound(report).catch(logProfileSyncError);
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

  return {
    observeUser: (callback) => authSdk.onAuthStateChanged(auth, callback),
    signIn: () => authSdk.signInWithPopup(auth, new authSdk.GoogleAuthProvider()),
    signOut: () => authSdk.signOut(auth),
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
      const { totals, recent, confirmed } = summarizeRecords(ownReports, peer.docs.map((doc) => doc.data()));
      syncProfile(uid, confirmed).catch(logProfileSyncError);
      return { totals, recent };
    },
    async loadProfile(uid) {
      const stats = (await dbSdk.getDocFromServer(profileDoc(uid))).data();
      return { win: stats?.win ?? 0, loss: stats?.loss ?? 0 };
    },
  };
}
