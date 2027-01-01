import { initializeApp } from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-app.js';
import {
  getAuth, GoogleAuthProvider, signInWithPopup, signInWithRedirect, signInAnonymously, signOut, linkWithPopup, linkWithRedirect,
  onAuthStateChanged, connectAuthEmulator,
} from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js';
import {
  getDatabase, ref, get, set, update, remove, push, onValue, onDisconnect, runTransaction,
  query, orderByChild, limitToLast, serverTimestamp, connectDatabaseEmulator,
} from './dati.js';
import { firebaseConfig } from './firebase-config.js';
import * as G from './game.js';
import * as T from './traditori.js';
import * as PR from './prove.js';
import * as O from './offline.js';
import * as P from './p2p.js';
import { Capo, Ospite } from './rete.js';

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const dbFirebase = getDatabase(app);
let db = dbFirebase; // nella stanza senza internet diventa il telefono del capo (rete.js)

// Sviluppo locale: apri la pagina con ?emulatori per usare gli emulatori Firebase invece del progetto vero.
if (new URLSearchParams(location.search).has('emulatori')) {
  connectAuthEmulator(auth, `http://${location.hostname}:9099`, { disableWarnings: true });
  connectDatabaseEmulator(dbFirebase, location.hostname, 9000);
}

const $app = document.getElementById('app');
const $titolo = document.getElementById('titolo');
const $aiuto = document.getElementById('aiuto');
const $toast = document.getElementById('toast');

// Stato locale della pagina. La verità sta nel Realtime Database: qui teniamo solo l'ultima copia ricevuta.
const S = {
  user: null,
  nome: '',
  stanze: [],
  roomId: null,
  room: null,
  mano: null,        // { ruolo, squadra, info } del round corrente
  manoRound: null,
  coperta: true,     // la carta parte sempre coperta
  mioVoto: null,
  scelta: null,      // voto selezionato ma non ancora confermato
  cambi: 0,          // quante volte hai cambiato scelta prima di confermare (per le curiosità)
  vista: null,       // 'classifica' quando sei fuori dalle stanze
  calcolando: false,
  cambiando: false,  // sta cambiando un voto già confermato
  off: O.partitaSalvata(), // partita senza campo in corso (un solo telefono), sopravvive ai ricaricamenti
};
let unsubStanze = null;
let unsubRoom = null;
let unsubConnessione = null;
let unsubNotte = null;
let unsubDisegno = null;
let offsetServer = 0; // differenza tra l'orologio del server e quello del telefono
onValue(ref(dbFirebase, '.info/serverTimeOffset'), (snap) => { offsetServer = snap.val() ?? 0; });

// Presenza: il server segna "online: false" da solo quando un telefono si disconnette (onDisconnect).
// Dopo questo margine senza capo stanza, il primo giocatore online prende il suo posto.
const MARGINE_CAPO_MS = 20_000;

// ---------- utilità ----------

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const roomPath = (id = S.roomId) => `rooms/${id}`;
const roomRef = (id = S.roomId) => ref(db, roomPath(id));
const ora = () => Date.now() + offsetServer;
const sonoHost = () => S.room?.hostUid === S.user?.uid;
const online = (uid) => S.room?.players?.[uid]?.online !== false;
// Pillola di un ruolo: emoji del ruolo davanti al testo, verde o rossa secondo la squadra.
const pillola = (ruolo, testo = ruolo, classe = '') => (G.RUOLI[ruolo]
  ? `<span class="pill ${G.squadraDi(ruolo)} ${classe}">${G.EMOJI[ruolo]} ${esc(testo)}</span>`
  : `<span class="pill ${classe}">${esc(testo)}</span>`);
const nomeDi = (uid) => (uid === G.CIELO ? `${G.EMOJI_CIELO} Cielo` : S.room?.inGioco?.[uid] ?? S.room?.players?.[uid]?.nome ?? 'giocatore uscito');

function toast(msg) {
  $toast.textContent = msg;
  $toast.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { $toast.hidden = true; }, 3500);
}

async function tenta(fn) {
  try { await fn(); } catch (e) { console.error(e); toast(e.message || String(e)); }
}

// ---------- auth ----------

onAuthStateChanged(auth, async (user) => {
  if (S.rete) return; // nella stanza senza internet resta l'identità con cui si è entrati
  S.user = user;
  if (!user) {
    unsubStanze?.(); unsubRoom?.(); unsubConnessione?.();
    Object.assign(S, { stanze: [], roomId: null, room: null, mano: null, manoRound: null });
    return render();
  }
  S.nome = localStorage.getItem('lupussino.nome') || user.displayName || `Ospite ${user.uid.slice(0, 4)}`;
  render(); // senza campo le operazioni sotto restano in attesa: intanto la pagina deve funzionare
  tenta(() => update(ref(dbFirebase, `users/${user.uid}`), { nome: S.nome, ospite: user.isAnonymous, ultimoAccesso: serverTimestamp() }));
  ascoltaStanze();
  const salvata = localStorage.getItem('lupussino.room');
  if (salvata && navigator.onLine) await tenta(() => entraInStanza(salvata, { soloSeGiaDentro: true }));
  render();
  if (navigator.onLine) {
    sincronizza();
    leggiPartite().then((p) => O.ricordaPartite(p, { uid: user.uid, nome: S.nome, ospite: user.isAnonymous })).catch(() => {});
  }
});

async function login() {
  const provider = new GoogleAuthProvider();
  try {
    await signInWithPopup(auth, provider);
  } catch (e) {
    if (e.code === 'auth/popup-blocked' || e.code === 'auth/operation-not-supported-in-this-environment') {
      await signInWithRedirect(auth, provider);
    } else throw e;
  }
}

async function salvaNome(nome) {
  nome = nome.trim().slice(0, 20);
  if (!nome) return;
  S.nome = nome;
  localStorage.setItem('lupussino.nome', nome);
  await update(ref(dbFirebase, `users/${S.user.uid}`), { nome });
  toast('Nome salvato');
}

// ---------- stanze ----------

// Una stanza è abbandonata se non c'è nessuno online; chi ne fa parte la vede ancora per un giorno.
const UN_GIORNO_MS = 24 * 3600 * 1000;
function stanzaViva(r) {
  const giocatori = Object.entries(r.players ?? {});
  if (giocatori.some(([, g]) => g.online !== false)) return true;
  return !!r.players?.[S.user?.uid] && ora() - (r.createdAt ?? 0) < UN_GIORNO_MS;
}

function ascoltaStanze() {
  unsubStanze?.();
  const q = query(ref(db, 'rooms'), orderByChild('createdAt'), limitToLast(50));
  unsubStanze = onValue(q, (snap) => {
    const stanze = [];
    snap.forEach((c) => { stanze.push({ id: c.key, ...c.val() }); });
    // anche quelle in corso (chi è uscito a metà partita deve poter rientrare), ma non quelle abbandonate
    S.stanze = stanze.filter(stanzaViva).reverse();
    S.tutteLeStanze = stanze.reverse();
    // aggiorna solo la lista, così non si perde quello che l'utente sta scrivendo nei campi
    const $lista = document.getElementById('lista-stanze');
    if ($lista && !S.room) $lista.innerHTML = listaStanze();
    const $admin = document.getElementById('admin-stanze');
    if ($admin && !S.room) $admin.innerHTML = listaAdmin();
  });
}

const mioGiocatore = () => ({ nome: S.nome, online: true, visto: serverTimestamp(), ospite: !!S.user.isAnonymous });

async function creaStanza(nome) {
  nome = nome.trim().slice(0, 30);
  if (!nome) return;
  const nuova = push(ref(db, 'rooms'));
  await set(nuova, {
    name: nome,
    hostUid: S.user.uid,
    status: 'lobby',
    round: 0,
    players: { [S.user.uid]: mioGiocatore() },
    createdAt: serverTimestamp(),
  });
  osservaStanza(nuova.key);
}

async function entraInStanza(id, { soloSeGiaDentro = false } = {}) {
  const snap = await get(roomRef(id));
  if (!snap.exists()) { localStorage.removeItem('lupussino.room'); return; }
  const room = snap.val();
  if (!room.players?.[S.user.uid]) {
    if (soloSeGiaDentro) { localStorage.removeItem('lupussino.room'); return; }
    if (room.status === 'playing') return toast('Partita già in corso, riprova dopo.');
    if (Object.keys(room.players ?? {}).length >= T.MAX) return toast('Stanza piena.');
    await set(ref(db, `${roomPath(id)}/players/${S.user.uid}`), mioGiocatore());
  }
  osservaStanza(id);
}

function osservaStanza(id) {
  unsubRoom?.();
  S.roomId = id;
  localStorage.setItem('lupussino.room', id);
  attivaPresenza(id);
  unsubRoom = onValue(roomRef(id), (snap) => {
    if (!snap.exists() || !snap.val().players?.[S.user.uid]) {
      if (S.room) toast('Sei fuori dalla stanza.');
      return lasciaLocalmente();
    }
    S.room = snap.val();
    const inGioco = !!S.room.inGioco?.[S.user.uid];
    if (S.room.status === 'playing' && S.room.tr) trOsserva();
    else if (S.room.status === 'playing' && inGioco && S.manoRound !== S.room.round) caricaMano();
    if (S.room.status === 'playing' && sonoHost() && tuttiHannoVotato()) chiudiVotoTraPoco();
    if (S.room.status === 'playing' && sonoHost() && S.room.fineVoto) chiudiVotoAllaScadenza();
    controllaCapo();
    render();
  }, (e) => { toast(e.message); lasciaLocalmente(); });
}

// A ogni (ri)connessione: "sono online", e chiedo al server di segnarmi offline quando cado.
function attivaPresenza(id) {
  unsubConnessione?.();
  const mioRef = ref(db, `${roomPath(id)}/players/${S.user.uid}`);
  unsubConnessione = onValue(ref(db, '.info/connected'), async (snap) => {
    if (!snap.val()) return;
    try {
      await onDisconnect(mioRef).update({ online: false, visto: serverTimestamp() });
      await update(mioRef, { online: true, visto: serverTimestamp() });
    } catch (e) { console.warn('presenza', e); } // es. sei stato rimosso dalla stanza
  });
}

async function disattivaPresenza() {
  unsubConnessione?.();
  unsubConnessione = null;
  if (S.roomId && S.user) await onDisconnect(ref(db, `${roomPath()}/players/${S.user.uid}`)).cancel().catch(() => {});
}

function lasciaLocalmente() {
  disattivaPresenza();
  unsubRoom?.();
  unsubRoom = null;
  unsubNotte?.();
  unsubNotte = null;
  unsubDisegno?.();
  unsubDisegno = null;
  clearTimeout(controllaCapo.timer);
  localStorage.removeItem('lupussino.room');
  Object.assign(S, { roomId: null, room: null, mano: null, manoRound: null, mioVoto: null });
  if (S.rete) chiudiRete();
  render();
}

async function esciDallaStanza() {
  const { room } = S;
  const uid = S.user.uid;
  if (room.status === 'playing' && room.inGioco?.[uid]) {
    if (!confirm('La partita è in corso: se esci gli altri non potranno finire il voto finché non rientri (la stanza resta nella lista). Uscire comunque?')) return;
    return lasciaLocalmente(); // resti tra i giocatori del round: potrai rientrare dalla stessa pagina
  }
  if (S.rete?.capo) {
    if (Object.keys(room.players).length > 1 && !confirm('Senza internet la stanza vive sul tuo telefono: se esci si chiude per tutti. Chiudere?')) return;
    await remove(roomRef()); // gli altri vedono la stanza sparire ed escono
    return lasciaLocalmente();
  }
  await disattivaPresenza();
  const altri = Object.keys(room.players).filter((u) => u !== uid);
  if (sonoHost()) {
    if (altri.length === 0) await remove(roomRef());
    else {
      const nuovo = altri.find(online) ?? altri[0];
      await update(roomRef(), { hostUid: nuovo, [`players/${uid}`]: null });
    }
  } else {
    await remove(ref(db, `${roomPath()}/players/${uid}`));
  }
  lasciaLocalmente();
}

async function rimuoviGiocatore(uid) {
  if (!sonoHost() || uid === S.user.uid) return;
  const inGioco = S.room.status === 'playing' && S.room.inGioco?.[uid];
  const avviso = inGioco ? ' Il round continua senza di lui/lei: il suo voto non conta e non può essere votato/a.' : '';
  if (!confirm(`Rimuovere ${nomeDi(uid)} dalla stanza?${avviso}`)) return;
  const modifiche = { [`players/${uid}`]: null };
  if (inGioco) Object.assign(modifiche, { [`inGioco/${uid}`]: null, [`voted/${uid}`]: null });
  if (inGioco && S.room.tr) modifiche[`tr/vivi/${uid}`] = null; // modalità Traditori: esce dal gioco come un eliminato
  await update(roomRef(), modifiche);
  S.rete?.capo?.scollega(uid);
}

// Se il capo stanza risulta offline da più di MARGINE_CAPO_MS, il primo giocatore online
// (in ordine fisso, uguale per tutti) diventa capo stanza. La transazione evita doppioni.
async function controllaCapo() {
  clearTimeout(controllaCapo.timer);
  const r = S.room;
  if (!r || !S.user || sonoHost() || S.rete) return;
  const capo = r.players?.[r.hostUid];
  if (capo && capo.online !== false) return;
  const candidati = Object.keys(r.players).filter((u) => u !== r.hostUid && online(u)).sort();
  if (candidati[0] !== S.user.uid) return;
  const attesa = capo ? (capo.visto ?? 0) + MARGINE_CAPO_MS - ora() : 0;
  if (attesa > 0) {
    controllaCapo.timer = setTimeout(controllaCapo, attesa + 500); // magari nel frattempo torna
    return;
  }
  const vecchio = r.hostUid;
  try {
    const { committed } = await runTransaction(ref(db, `${roomPath()}/hostUid`), (attuale) => (attuale === vecchio ? S.user.uid : undefined));
    if (committed) toast('Il capo stanza è offline: ora sei tu il capo stanza.');
  } catch (e) {
    console.warn('promozione rifiutata', e);
    controllaCapo.timer = setTimeout(controllaCapo, 5000);
  }
}

// ---------- partita ----------

// Solo il capo stanza: distribuisce le carte, scrive a ognuno la sua mano (leggibile solo da lui)
// e conserva il mazzo completo in un nodo leggibile solo dal capo stanza. Tutto in una scrittura atomica.
async function avviaPartita() {
  const uids = Object.keys(S.room.players);
  if (traditoriScelti()) return avviaTraditori();
  if (!G.puoIniziare(uids.length)) return toast(`Servono da ${G.MIN_GIOCATORI} a ${G.MAX_GIOCATORI} giocatori.`);
  const nomi = Object.fromEntries(uids.map((u) => [u, S.room.players[u].nome]));
  const { assegnazioni, scarti } = G.distribuisci(uids);
  const mani = G.informazioni(assegnazioni, scarti, nomi);
  const round = (S.room.round ?? 0) + 1;

  const modifiche = {
    [`secret/${S.roomId}/${round}`]: { assegnazioni, scarti },
    [`${roomPath()}/status`]: 'playing',
    [`${roomPath()}/round`]: round,
    [`${roomPath()}/inGioco`]: nomi,
    [`${roomPath()}/iniziatoIl`]: serverTimestamp(),
    [`${roomPath()}/nGiocatori`]: uids.length, // il mazzo del round resta questo anche se poi qualcuno viene rimosso
    [`${roomPath()}/voted`]: null,
    [`${roomPath()}/result`]: null,
    // timer di discussione: alla scadenza il voto si chiude per tutti
    [`${roomPath()}/fineVoto`]: minutiTimer(S.room) ? ora() + minutiTimer(S.room) * 60_000 : null,
    [`${roomPath()}/durataVoto`]: minutiTimer(S.room) ? minutiTimer(S.room) * 60_000 : null,
  };
  for (const uid of uids) modifiche[`hands/${S.roomId}/${round}/${uid}`] = mani[uid];
  await update(ref(db), modifiche);
}

async function caricaMano() {
  const round = S.room.round;
  S.manoRound = round;
  S.coperta = true;
  S.mano = null;
  S.mioVoto = null;
  S.scelta = null;
  S.cambi = 0;
  S.cambiando = false;
  const [mano, voto] = await Promise.all([
    get(ref(db, `hands/${S.roomId}/${round}/${S.user.uid}`)),
    get(ref(db, `votes/${S.roomId}/${round}/${S.user.uid}`)),
  ]);
  if (S.manoRound !== round) return;
  S.mano = mano.val();
  S.mioVoto = voto.val()?.bersaglio ?? null;
  S.cambi = voto.val()?.cambi ?? 0;
  render();
}

// Il voto è in due tempi: tocchi un nome per sceglierlo (puoi cambiare idea), poi confermi.
// Anche dopo la conferma si può cambiare voto, finché la partita non è chiusa.
async function confermaVoto() {
  const bersaglio = S.scelta;
  if (!bersaglio || (S.mioVoto && !S.cambiando)) return;
  if (votoChiuso()) { render(); return toast('Tempo scaduto: il voto è chiuso.'); }
  if (bersaglio !== S.mioVoto) {
    const modifiche = { [`votes/${S.roomId}/${S.room.round}/${S.user.uid}`]: { bersaglio, cambi: S.cambi, at: serverTimestamp() } };
    if (!S.room.voted?.[S.user.uid]) modifiche[`${roomPath()}/voted/${S.user.uid}`] = true;
    await update(ref(db), modifiche);
  }
  S.mioVoto = bersaglio;
  S.cambiando = false;
  render();
}

function cambiaVoto() {
  S.cambiando = true;
  S.scelta = S.mioVoto;
  render();
}

// Quando tutti hanno votato restano pochi secondi per cambiare idea, poi il capo chiude il voto.
const ULTIMI_SECONDI_MS = 5000;
function chiudiVotoTraPoco() {
  if (chiudiVotoTraPoco.timer) return;
  chiudiVotoTraPoco.timer = setTimeout(() => {
    chiudiVotoTraPoco.timer = null;
    if (S.room?.status === 'playing' && sonoHost() && tuttiHannoVotato()) calcolaRisultato();
  }, ULTIMI_SECONDI_MS);
}

// Timer scaduto: il capo chiude il voto con i voti dati fin lì (chi non ha votato vota il cielo).
function chiudiVotoAllaScadenza() {
  const fine = S.room.fineVoto;
  if (chiudiVotoAllaScadenza.fine === fine) return;
  chiudiVotoAllaScadenza.fine = fine;
  clearTimeout(chiudiVotoAllaScadenza.timer);
  chiudiVotoAllaScadenza.timer = setTimeout(() => {
    if (S.room?.status === 'playing' && S.room.fineVoto === fine && sonoHost()) calcolaRisultato();
  }, Math.max(0, fine - ora()) + 1500);
}
const votoChiuso = () => !!S.room?.fineVoto && ora() > S.room.fineVoto;

function tuttiHannoVotato() {
  const uids = Object.keys(S.room.inGioco ?? {});
  return uids.length > 0 && uids.every((u) => S.room.voted?.[u]);
}

// Solo il capo stanza: legge mazzo e voti, calcola il vincitore, rivela tutto e salva lo storico.
async function calcolaRisultato() {
  if (S.calcolando) return;
  S.calcolando = true;
  try {
    const round = S.room.round;
    const [mazzoSnap, votiSnap] = await Promise.all([
      get(ref(db, `secret/${S.roomId}/${round}`)),
      get(ref(db, `votes/${S.roomId}/${round}`)),
    ]);
    const mazzo = mazzoSnap.val();
    // contano solo i giocatori ancora nel round (chi è stato rimosso esce dal conteggio)
    const presenti = (u) => u in (S.room.inGioco ?? {});
    const schede = Object.entries(votiSnap.val() ?? {}).filter(([u]) => presenti(u));
    const voti = Object.fromEntries(schede.map(([u, v]) => [u, v.bersaglio]));
    // allo scadere del timer chi non ha votato vota il cielo
    const automatici = {};
    if (S.room.fineVoto) for (const u of Object.keys(S.room.inGioco ?? {})) if (!voti[u]) { voti[u] = G.CIELO; automatici[u] = true; }
    const cambi = Object.fromEntries(schede.map(([u, v]) => [u, v.cambi ?? 0]));
    const inizio = S.room.iniziatoIl;
    const tempi = inizio ? Object.fromEntries(schede.filter(([, v]) => v.at).map(([u, v]) => [u, v.at - inizio])) : {};
    const esito = G.esitoVoto(mazzo.assegnazioni, voti);
    esito.vincitori = esito.vincitori.filter(presenti);
    const ruoli = Object.fromEntries(Object.entries(mazzo.assegnazioni).filter(([u]) => presenti(u)));
    const ospiti = Object.fromEntries(Object.keys(ruoli).filter((u) => S.room.players?.[u]?.ospite).map((u) => [u, true]));
    const punti = G.punteggi(ruoli, voti, esito, automatici);
    G.bonusSerie(punti, S.room.classifica, esito.vincitori);
    const partita = {
      ...esito, ruoli, scarti: mazzo.scarti, voti, automatici, cambi, tempi, ospiti, punti, giocatori: S.room.inGioco, finitaIl: Date.now(),
    };
    const storico = await leggiPartite().catch(() => []);
    const result = { ...partita, fatti: G.curiosita(partita, storico) };

    const modifiche = {
      [`${roomPath()}/status`]: 'ended',
      [`${roomPath()}/result`]: result,
      [`${roomPath()}/classifica`]: G.aggiungiAllaClassifica(S.room.classifica, partita),
    };
    const storia = { roomId: S.roomId, round, hostUid: S.user.uid, ...partita };
    // senza internet la partita resta sul telefono del capo e va in games/ quando torna la rete
    if (S.rete) O.accoda(`${S.roomId}_${round}`, { ...storia, offline: true });
    else modifiche[`games/${S.roomId}_${round}`] = { ...storia, finitaIl: serverTimestamp() };
    await update(ref(db), modifiche);
  } catch (e) {
    console.error(e); toast(e.message);
  } finally {
    S.calcolando = false;
  }
}

// Storico partite (base di classifiche e curiosità). Con pochi amici restano poche migliaia di righe.
async function leggiPartite() {
  if (S.rete) return O.storico();
  const snap = await get(query(ref(dbFirebase, 'games'), orderByChild('finitaIl'), limitToLast(2000)));
  const partite = [];
  snap.forEach((c) => { partite.push(c.val()); });
  return partite;
}

async function apriClassifica() {
  S.vista = 'classifica';
  S.classifiche = null;
  render();
  let partite;
  S.classificheLocali = !navigator.onLine;
  if (navigator.onLine) {
    partite = await leggiPartite().catch(() => null);
    if (partite) O.ricordaPartite(partite, { uid: S.user.uid, nome: S.nome, ospite: S.user.isAnonymous });
  }
  if (!partite) { partite = O.storico(); S.classificheLocali = true; }
  const promossi = S.classificheLocali ? new Set() : await ospitiPromossi(partite).catch(() => new Set());
  S.classifiche = G.classifiche(partite, { promossi });
  render();
}

async function nuovaPartita() {
  await update(roomRef(), { status: 'lobby', inGioco: null, voted: null, result: null, fineVoto: null, durataVoto: null, tr: null });
}

// Il boss (account Google di Mattia, deciso nelle regole del database) può eliminare qualsiasi stanza.
const BOSS = 'nocerino.mattia@gmail.com';
const sonoBoss = () => S.user?.email === BOSS && S.user.emailVerified && !S.rete;

function listaAdmin() {
  const righe = (S.tutteLeStanze ?? []).map((r) => {
    const giocatori = Object.values(r.players ?? {});
    const online = giocatori.filter((g) => g.online !== false).length;
    const giorni = Math.floor((ora() - (r.createdAt ?? 0)) / UN_GIORNO_MS);
    const stato = { playing: '🎲 in corso', ended: 'finita' }[r.status] ?? 'in attesa';
    return `<li><div><strong>${esc(r.name)}</strong><br><span class="muted">${stato} · ${online}/${giocatori.length} online · ${giorni ? `${giorni} g fa` : 'oggi'}</span></div>
      <button class="danger" data-action="elimina-stanza" data-id="${esc(r.id)}">Elimina</button></li>`;
  }).join('');
  return righe ? `<ul class="list">${righe}</ul>` : '<p class="muted">Nessuna stanza.</p>';
}

async function eliminaStanza(id) {
  const r = S.tutteLeStanze?.find((x) => x.id === id);
  const avviso = r?.status === 'playing' ? ' C\'è una partita in corso: i giocatori verranno buttati fuori.' : '';
  if (!confirm(`Eliminare "${r?.name ?? id}"?${avviso}`)) return;
  await update(ref(db), {
    [`rooms/${id}`]: null, [`hands/${id}`]: null, [`secret/${id}`]: null, [`votes/${id}`]: null,
    [`notte/${id}`]: null, [`azioni/${id}`]: null, [`traditori/${id}`]: null, [`disegni/${id}`]: null,
  });
  toast('Stanza eliminata');
}

// Hard reset: svuota tutto il database (stanze, partite, classifiche, profili). Solo il boss, con doppia conferma.
async function svuotaDatabase() {
  if (!confirm('Svuotare TUTTO il database? Spariscono stanze, partite, classifiche e profili di tutti. Non si torna indietro.')) return;
  const parola = prompt('Ultima conferma: scrivi SVUOTA per cancellare tutto.');
  if (parola?.trim() !== 'SVUOTA') return toast('Annullato: niente è stato cancellato.');
  await update(ref(db), { rooms: null, hands: null, secret: null, votes: null, games: null, users: null, notte: null, azioni: null, traditori: null, disegni: null });
  toast('Database svuotato');
}

async function chiudiStanza() {
  if (!confirm('Chiudere la stanza per tutti? La classifica della stanza andrà persa (le partite restano nello storico).')) return;
  await remove(roomRef());
}

// ---------- ospite → Google ----------
// Collega Google al profilo ospite: l'uid resta lo stesso, quindi partite e punti già giocati restano suoi.
async function collegaGoogle() {
  const provider = new GoogleAuthProvider();
  try {
    await linkWithPopup(auth.currentUser, provider);
  } catch (e) {
    if (e.code === 'auth/popup-blocked' || e.code === 'auth/operation-not-supported-in-this-environment') return linkWithRedirect(auth.currentUser, provider);
    if (e.code === 'auth/credential-already-in-use' || e.code === 'auth/email-already-in-use') {
      throw new Error('Questo account Google è già usato su Lupussino: entra con quello (le partite da ospite restano all\'ospite).');
    }
    throw e;
  }
  await auth.currentUser.reload();
  S.user = auth.currentUser;
  S.nome = localStorage.getItem('lupussino.nome') || S.user.displayName || S.nome;
  await update(ref(dbFirebase, `users/${S.user.uid}`), { nome: S.nome, ospite: false });
  if (S.room) await update(ref(db, `${roomPath()}/players/${S.user.uid}`), { ospite: false }).catch(() => {});
  toast('Account Google collegato: ora entri in classifica ✅');
  render();
}

// Gli ospiti che poi hanno collegato Google tornano in classifica con le partite giocate da ospite.
async function ospitiPromossi(partite) {
  const ospiti = [...new Set(partite.flatMap((p) => Object.keys(p.ospiti ?? {})))].slice(0, 200);
  const letti = await Promise.all(ospiti.map((u) => get(ref(dbFirebase, `users/${u}/ospite`)).then((x) => [u, x.val()]).catch(() => [u, null])));
  return new Set(letti.filter(([, ospite]) => ospite === false).map(([u]) => u));
}

// ---------- viste ----------

function render() {
  schermoAcceso();
  setTimeout(aggiornaTimer);
  aggiornaTesta();
  if (S.off) {
    $app.innerHTML = vistaOffline();
    if (S.off.fase === 'fine') festeggia(S.off.id, S.off.result, nomiVincitori(S.off.result, (u) => S.off.giocatori[u]));
    return dopoRender();
  }
  if ((S.rete && !S.room) || S.vista === 'rete') { $app.innerHTML = vistaRete(); return dopoRender(); }
  if (!S.user) { $app.innerHTML = vistaLogin(); return dopoRender(); }
  if (!S.room && S.vista === 'classifica') { $app.innerHTML = vistaClassifica(); return dopoRender(); }
  if (!S.room) { $app.innerHTML = vistaHome(); return dopoRender(); }
  // durante una prova non si ridisegna la pagina (si perderebbero tastiera e gioco): si aggiorna solo il contatore
  if (provaInCorso()) { aggiornaStatoTr(); return dopoRender(); }
  const tr = S.room.status === 'playing' && S.room.tr;
  const viste = { lobby: vistaLobby, playing: tr ? vistaTraditori : vistaPartita, ended: S.room.result?.modalita === 'traditori' ? vistaRisultatoTr : vistaRisultato };
  $app.innerHTML = avvisoRete() + (viste[S.room.status]?.() ?? '');
  if (tr) { montaProva(); montaDisegno(); }
  if (S.room.status === 'ended' && S.room.result) {
    const io = Object.values(S.room.result.vincitori ?? {}).includes(S.user.uid);
    festeggia(`${S.roomId}/${S.room.round}`, S.room.result, S.room.result.vincitore === G.PAREGGIO ? 'Non vince nessuno' : io ? 'Hai vinto 🎉' : 'Hai perso');
  }
  dopoRender();
}

// Dopo ogni disegno della pagina: menu e foglio aperti si aggiornano, e la guida della fase appare se è nuova.
function dopoRender() {
  aggiornaMenu();
  aggiornaFoglio();
  const g = guidaCorrente();
  $aiuto.hidden = !g;
  if (g) mostraGuida(g);
}

// In alto: il nome della stanza quando sei dentro, altrimenti il titolo del gioco.
function aggiornaTesta() {
  const stanza = S.room?.name ?? (S.off ? '📴 Un solo telefono' : null);
  $titolo.innerHTML = stanza
    ? `<span class="titolo-stanza">${esc(stanza)}</span><small class="edizione">🐺 Lupussino${S.rete ? ' · 📡 senza internet' : ''}</small>`
    : '🐺 Lupussino<small class="edizione">Next Gen Edition</small>';
}

// Una schermata = una fase: passi in alto, cosa fare in una riga, il contenuto al centro e i bottoni in fondo.
function schermo({ passi = '', timer = '', titolo = '', destra = '', sotto = '', corpo = '', azioni = '', classe = '' }) {
  return `<section class="schermo ${classe}">
    ${passi}${timer}
    ${titolo ? `<div class="fase-testa"><div class="titolo-riga"><h2>${titolo}</h2>${destra ? `<span class="muted">${destra}</span>` : ''}</div>
      ${sotto ? `<p class="cosa-fare">${sotto}</p>` : ''}</div>` : ''}
    <div class="fase-corpo">${corpo}</div>
    ${azioni ? `<div class="azioni">${azioni}</div>` : ''}
  </section>`;
}
const barraPassi = (lista, attivo) => `<ol class="passi">${lista.map((p, i) => `<li class="${i < attivo ? 'fatto' : i === attivo ? 'ora' : ''}">${p}</li>`).join('')}</ol>`;
const barraTimer = (fine, durata) => (fine ? `<div class="timer" data-fine="${fine}" data-durata="${durata ?? 1}"><span class="timer-barra"></span><span class="timer-testo"></span></div>` : '');

// ---------- menu ☰ ----------
// Tutto quello che non serve per giocare la fase corrente: giocatori, classifica, ruoli, regole, uscita.
function vociMenu() {
  const voce = (action, testo, extra = '') => `<li><button class="voce" data-action="${action}" ${extra}>${testo}</button></li>`;
  const pagina = (p, testo) => voce('menu-pagina', testo, `data-id="${p}"`);
  const v = [];
  if (S.off) {
    v.push(voce('mazzo', '🃏 Ruoli in gioco'), voce('regole', '📖 Regole'));
    v.push(voce('off-chiudi', S.off.fase === 'fine' || S.off.fase === 'setup' ? '🏠 Torna alla home' : '✖️ Interrompi la partita', 'class="voce pericolo"'));
    return v;
  }
  if (S.room) {
    const r = S.room;
    const tr = r.tr || traditoriScelti() || r.result?.modalita === 'traditori';
    v.push(pagina('giocatori', `👥 Giocatori <span class="tag">${Object.keys(r.players ?? {}).length}</span>`));
    v.push(pagina('classifica', '🏆 Classifica della stanza'));
    if (!tr) v.push(voce('mazzo', '🃏 Ruoli in gioco'));
    v.push(voce('regole', '📖 Regole'));
    if (S.rete?.capo) v.push(voce('rete-aggiungi', `📷 Aggiungi o ricollega un telefono <span class="tag" id="n-telefoni">${S.rete.capo.collegati().length} collegati</span>`));
    v.push(voce('esci', '🚪 Esci dalla stanza', 'class="voce pericolo"'));
    if (sonoHost() && !S.rete) v.push(voce('chiudi-stanza', '✖️ Chiudi la stanza per tutti', 'class="voce pericolo"'));
    return v;
  }
  if (S.user && S.vista !== 'rete') {
    v.push(pagina('nome', `✏️ Il tuo nome: <strong>${esc(S.nome)}</strong>`));
    if (S.user.isAnonymous && !S.user.locale) v.push(voce('collega', '🔗 Collega Google (ora sei ospite)'));
    v.push(voce('classifica', '🏆 Classifiche'));
    v.push(voce('rete-unisciti', '📷 Entra in una stanza senza internet'));
    if (Capo.salvato()?.roomId) v.push(voce('rete-riprendi', '↩️ Riprendi la tua stanza senza internet'));
  } else if (!S.user) {
    v.push(voce('rete-apri', '📴 Senza internet? Gioca senza account'));
  }
  v.push(voce('regole', '📖 Regole'));
  if (sonoBoss() && !S.room) v.push(pagina('admin', '🛠️ Gestione stanze (solo tu)'));
  if (S.user && !S.rete && !S.user.locale) v.push(voce('logout', `👋 Esci dall'account <span class="muted">${esc(S.nome)}</span>`, 'class="voce pericolo"'));
  return v;
}

function listaGiocatori() {
  const r = S.room;
  const t = r.status === 'playing' ? r.tr : null;
  const eventi = t ? eventiTr(t) : [];
  return `<ul class="list">${Object.keys(r.players).map((u) => {
    const fuori = t && r.inGioco?.[u] ? uscita(u, eventi) : null;
    const stato = t && r.inGioco?.[u] ? (fuori ?? (fattoOra(u) && SCELTE_FASE.includes(t.fase) ? '✓ fatto' : '')) : '';
    return `<li>
    <span>${t && r.inGioco?.[u] ? (vivo(u) ? '🙂 ' : '👻 ') : ''}${u === r.hostUid ? '👑 ' : ''}${esc(r.players[u].nome)}${u === S.user.uid ? ' <span class="tag">tu</span>' : ''}${online(u) ? '' : ' <span class="tag">offline</span>'}
      ${stato ? `<br><span class="muted piccolo">${stato}</span>` : ''}</span>
    ${sonoHost() && u !== S.user.uid ? `<button class="link" data-action="rimuovi" data-uid="${esc(u)}">rimuovi</button>` : ''}</li>`;
  }).join('')}</ul>`;
}

function paginaMenu(p) {
  if (p === 'giocatori' && S.room) {
    const t = S.room.status === 'playing' ? S.room.tr : null;
    return `<h2>👥 Giocatori</h2>${t ? `<p class="muted piccolo">${viviUids().length} vivi · i Traditori sono da ${T.MIN_TRADITORI} a ${T.MAX_TRADITORI}, nessuno sa quanti</p>` : ''}
      ${listaGiocatori()}${sonoHost() ? '<p class="muted piccolo">Sei il capo stanza 👑: puoi togliere chi non gioca.</p>' : ''}`;
  }
  if (p === 'classifica' && S.room) return classificaStanza(S.room.classifica);
  if (p === 'nome') {
    return `<h2>✏️ Il tuo nome</h2><form data-form="nome" class="stack"><input name="nome" value="${esc(S.nome)}" maxlength="20" required>
      <button class="primary full">Salva</button></form>`;
  }
  if (p === 'admin' && sonoBoss()) {
    return `<h2>🛠️ Gestione stanze</h2><div id="admin-stanze">${listaAdmin()}</div>
      <details class="pericolo"><summary>☢️ Zona pericolosa</summary>
        <p class="muted">Cancella tutto: stanze, partite, classifiche e profili. Ti chiede due conferme.</p>
        <button class="danger full" data-action="svuota-db">Svuota tutto il database</button></details>`;
  }
  return null;
}

function htmlMenu() {
  const p = S.menuPagina && paginaMenu(S.menuPagina);
  const testa = `<div class="menu-testa">${p ? '<button class="icona" data-action="menu-indietro" aria-label="Indietro">←</button>' : '<strong>Menu</strong>'}
    <button class="icona" data-action="menu-chiudi" aria-label="Chiudi">✕</button></div>`;
  return `${testa}<div class="menu-corpo">${p ?? `<ul class="voci">${vociMenu().join('')}</ul>`}</div>`;
}

function apriMenu() {
  let $m = document.querySelector('dialog.menu');
  if (!$m) {
    $m = document.createElement('dialog');
    $m.className = 'menu';
    $m.addEventListener('click', (e) => { if (e.target === $m) $m.close(); });
    $m.addEventListener('close', () => { $m.remove(); S.menuPagina = null; });
    document.body.append($m);
  }
  S.menuPagina = null;
  $m.innerHTML = htmlMenu();
  if (!$m.open) $m.showModal();
}
function chiudiMenu() { document.querySelector('dialog.menu')?.close(); }
// Si aggiorna in diretta (giocatori che entrano, classifica), ma non mentre si scrive il nome.
function aggiornaMenu() {
  const $m = document.querySelector('dialog.menu');
  if ($m && S.menuPagina !== 'nome') $m.innerHTML = htmlMenu();
}

// ---------- foglio dal basso ----------
// Per le scelte (voti, sospetti, vittime), la creazione di una stanza e i dettagli di fine partita.
function htmlFoglio(f) {
  if (f.tipo === 'voto') return foglioVoto();
  if (f.tipo === 'tr') return foglioTr(f);
  if (f.tipo === 'dettagli') return S.room?.result ? (S.room.result.modalita === 'traditori' ? dettagliTr(S.room.result) : dettagliRisultato(S.room.result, nomeDi)) : null;
  if (f.tipo === 'dettagli-off') return S.off?.result ? dettagliRisultato(S.off.result, (u) => S.off.giocatori[u] ?? '???') : null;
  if (f.tipo === 'crea') return foglioCrea();
  return null;
}
function apriFoglio(tipo, extra = {}) {
  chiudiMenu();
  let $f = document.querySelector('dialog.foglio');
  if (!$f) {
    $f = document.createElement('dialog');
    $f.className = 'foglio';
    $f.addEventListener('click', (e) => { if (e.target === $f) $f.close(); });
    $f.addEventListener('close', () => {
      const tipo = S.foglio?.tipo;
      $f.remove();
      S.foglio = null;
      // chiusa senza confermare: il voto resta quello di prima
      if (tipo === 'voto' && S.cambiando) { S.cambiando = false; render(); }
      if (tipo === 'tr' && S.trCambia) { S.trCambia = false; render(); }
    });
    document.body.append($f);
  }
  S.foglio = { tipo, ...extra };
  const html = htmlFoglio(S.foglio);
  if (!html) return $f.close();
  $f.innerHTML = `<div class="foglio-maniglia"></div>${html}`;
  if (!$f.open) $f.showModal();
}
function chiudiFoglio() { document.querySelector('dialog.foglio')?.close(); }
function aggiornaFoglio() {
  const $f = document.querySelector('dialog.foglio');
  if (!$f || !S.foglio || S.foglio.tipo === 'crea') return;
  const html = htmlFoglio(S.foglio);
  if (!html) return $f.close(); // la fase è cambiata: la scelta non serve più
  $f.innerHTML = `<div class="foglio-maniglia"></div>${html}`;
}

function foglioCrea() {
  const offline = !navigator.onLine;
  const modo = (valore, testo, attivo) => `<label class="modo"><input type="radio" name="modo" value="${valore}" ${attivo ? 'checked' : ''}> ${testo}</label>`;
  return `<h2>＋ Nuova stanza</h2>
    <form data-form="crea" class="stack">
      <input name="nome" placeholder="Nome della stanza" maxlength="30" value="Stanza di ${esc(S.nome)}" required aria-label="Nome della stanza">
      <button class="primary full">Crea e invita gli amici</button>
      <details class="modi-altri" ${offline ? 'open' : ''}><summary>Niente internet?</summary>
        <div class="modi">
          ${modo('online', '🌐 Online (normale)', !offline)}
          ${modo('rete', '📡 Un telefono a testa, con l\'hotspot', offline)}
          ${modo('telefono', '📴 Un solo telefono che passa di mano', false)}
        </div></details>
    </form>
    <p class="muted piccolo">Gli amici la trovano nella lista delle stanze aperte e toccano Entra.</p>`;
}

// ---------- guida ----------
// A ogni fase nuova un cartello a tutto schermo spiega cosa fare, così non serve spiegarlo a voce.
// Si vede una volta per fase (anche ricaricando la pagina); il "?" in alto lo riapre.
const guideViste = new Set(JSON.parse(sessionStorage.getItem('lupussino.guide') ?? '[]'));
function mostraGuida(g, forza = false) {
  if (!forza && (guideViste.has(g.chiave) || document.querySelector('.guida'))) return;
  if (!forza && document.querySelector('dialog[open]')) return; // non copre un QR o una scelta aperta: la vedrà dopo
  guideViste.add(g.chiave);
  sessionStorage.setItem('lupussino.guide', JSON.stringify([...guideViste].slice(-60)));
  document.querySelector('.guida')?.remove();
  const $g = document.createElement('div');
  $g.className = `guida ${g.classe ?? ''}`;
  $g.setAttribute('role', 'dialog');
  $g.innerHTML = `<div class="guida-scheda">
      <div class="guida-emoji">${g.emoji}</div>
      <h2>${g.titolo}</h2>
      ${g.testo?.length ? g.testo.map((r) => `<p class="guida-testo">${r}</p>`).join('') : ''}
      ${g.righe?.length ? `<ol class="guida-passi">${g.righe.map((r) => `<li>${r}</li>`).join('')}</ol>` : ''}
      ${g.nota ? `<p class="muted piccolo">${g.nota}</p>` : ''}
      <button class="primary full" data-guida-ok>${g.bottone ?? 'Ho capito'}</button></div>`;
  $g.addEventListener('click', (e) => { if (e.target.closest('[data-guida-ok]') || e.target === $g) $g.remove(); });
  document.body.append($g);
}

function guidaCorrente() {
  if (S.off || !S.user || !S.room) return null;
  const r = S.room;
  if (r.status === 'lobby') {
    const trOn = traditoriScelti();
    return {
      chiave: `lobby:${S.roomId}`, emoji: '🐺', titolo: `Sei in ${esc(r.name)}`,
      righe: sonoHost()
        ? ['Aspetta che entrino tutti: li vedi in questa schermata.', trOn ? 'Modalità Traditori attiva.' : `Si gioca da ${G.MIN_GIOCATORI} a ${G.MAX_GIOCATORI}${T.puoGiocare(Object.keys(r.players).length) ? ` (o fino a ${T.MAX} ai Traditori)` : ''}.`, 'Quando ci siete tutti premi <strong>Avvia</strong>.']
        : ['Aspetta che entrino tutti.', `${esc(r.players[r.hostUid]?.nome ?? 'Il capo stanza')} avvia la partita quando siete pronti.`],
      nota: 'Regole, ruoli, giocatori e classifica sono nel menu ☰ in alto a destra.',
    };
  }
  if (r.status !== 'playing' || !r.inGioco?.[S.user.uid]) return null;
  if (!r.tr) {
    const m = minutiTimer(r);
    return {
      chiave: `carta:${S.roomId}:${r.round}`, emoji: '🂠', titolo: `Partita ${r.round}: si gioca!`,
      righe: [
        'Tocca la carta e guarda il tuo ruolo <strong>senza farlo vedere</strong>.',
        'Discutete a voce: i buoni cercano gli assassini, i cattivi bluffano.',
        `Premi <strong>Vota</strong> e scegli chi è l'assassino, o ${G.EMOJI_CIELO} Cielo se pensi che non ce ne siano.`,
      ],
      nota: m ? `Avete ${m} minuti: allo scadere chi non ha votato vota il cielo.` : 'Il voto si chiude quando hanno votato tutti.',
    };
  }
  return guidaTr();
}

function guidaTr() {
  const r = S.room;
  const t = r.tr;
  const io = S.user.uid;
  const fantasma = !vivo(io);
  const traditore = S.mano?.ruolo === T.TRADITORE;
  const k = `tr:${S.roomId}:${t.chiave}`;
  const chiDi = (u) => `<strong>${esc(nomeDi(u))}</strong>`;
  const a = t.annuncio;
  if (t.fase === 'tavola') {
    const giro = t.giro ? T.statoGiro(t.giro, ora()) : null;
    const tipo = tipoGiro(t.giro);
    if (giro && giro.finito) {
      return { chiave: `${k}:voto`, emoji: '🗣️', titolo: 'Ora discutete e votate', righe: [
        t.giro.tipo === 'domanda' ? 'Chi ha detto un numero strano?' : t.giro.tipo === 'disegno' ? 'Chi ha fatto un tratto che non c\'entra?' : 'Chi ha detto una parola sospetta?',
        fantasma ? 'Sei un fantasma: scommetti su chi verrà espulso.' : 'Premi <strong>Vota</strong> e scegli chi espellere. Puoi cambiare finché la fase è aperta.',
        'Chi esce rivela il suo ruolo.'] };
    }
    if (giro?.partito) return null; // il giro è in corso: nessun cartello sopra chi sta parlando
    const primo = t.giorno === 1;
    return {
      chiave: k, emoji: primo ? '😈' : tipo.emoji, titolo: primo ? 'Traditori: si comincia!' : `Giorno ${t.giorno}: ${tipo.nome}`,
      righe: [
        ...(primo ? ['Tocca la carta in alto: scopri se sei <strong>Fedele</strong> o <strong>Traditore</strong>. Non farla vedere!'] : []),
        SPIEGA_GIRO[t.giro?.tipo ?? 'parola'],
        'L\'app chiama un nome alla volta: <strong>10 secondi</strong> a testa.',
        'Poi si discute e si vota chi espellere.',
      ],
      nota: sonoHost() ? 'Sei il capo stanza: quando siete pronti premi <strong>Inizia il giro</strong> e alza il volume.' : '',
    };
  }
  if (t.fase === 'ballottaggio') {
    return { chiave: k, emoji: '⚖️', titolo: 'Ballottaggio', righe: [`Parità: si rivota solo tra ${Object.keys(t.candidati ?? {}).map(chiDi).join(' e ')}.`, 'Se è ancora pari decide la sorte.'] };
  }
  if (t.fase === 'notte') {
    if (fantasma) return { chiave: k, emoji: '🌙', titolo: `Notte ${t.giorno}`, righe: ['I Traditori scelgono la vittima, i Fedeli dicono chi sospettano.', 'Tu sei un fantasma: aspetta il mattino.'] };
    return traditore
      ? { chiave: k, emoji: '😈', titolo: `Notte ${t.giorno}: si uccide`, classe: 'notte', righe: ['Scegli con gli altri Traditori chi uccidere: vedi le loro scelte in diretta.', 'Vince la vittima più scelta; con la parità decide la sorte.', 'Fai finta di niente: anche i Fedeli stanno toccando il telefono.'] }
      : { chiave: k, emoji: '🌙', titolo: `Notte ${t.giorno}`, classe: 'notte', righe: ['Scegli chi pensi che sia un Traditore. È segreto: domattina si vede solo il conteggio.', `Se indovini prendi +${T.PUNTI.sospettoGiusto}.`, 'Tutti toccano il telefono, così nessuno si tradisce.'] };
  }
  if (t.fase === 'mattina') {
    const testo = { ucciso: [`☠️`, `Stanotte è stato ucciso ${a?.uid ? chiDi(a.uid) : 'qualcuno'}`], salvo: ['🛡️', 'Stanotte non è morto nessuno'], 'nessuno-notte': ['🌅', 'Stanotte non è successo niente'] }[a?.tipo] ?? ['🌅', `Giorno ${t.giorno}`];
    return { chiave: k, emoji: testo[0], titolo: testo[1], testo: [a?.uid === io ? 'Eri tu: ora sei un fantasma 👻. Non parlare dei ruoli!' : 'Guardate il conteggio dei sospetti: chi è il più sospettato?', 'Poi c\'è la prova: un minigioco sul telefono.'] };
  }
  if (t.fase === 'prova') {
    return { chiave: k, emoji: '🎯', titolo: `La prova: ${PR.TIPI[t.prova?.tipo]?.nome ?? 'minigioco'}`, righe: fantasma ? ['I vivi giocano un minigioco sul telefono. Tu guarda.']
      : ['Un minigioco sul telefono, tutti insieme.', 'Chi vince riceve <strong>in segreto</strong> un premio a sorpresa (scudo, pugnale o busta).', 'Leggi le istruzioni e tocca per iniziare.'] };
  }
  if (t.fase === 'esito') {
    const e = { espulso: ['🚪', `${chiDi(a?.uid)} è stato espulso`, `Era ${pillTr(a?.ruolo, a?.ruolo ?? '')}`], nessuno: [G.EMOJI_CIELO, 'Oggi nessuno viene espulso', ''], finale: ['🚪', `${chiDi(a?.uid)} è stato espulso`, 'Il ruolo resta segreto fino alla fine.'] }[a?.tipo];
    if (!e) return null;
    return { chiave: k, emoji: e[0], titolo: e[1], testo: [e[2], '<span class="muted">I voti di tutti sono sullo schermo.</span>'].filter(Boolean) };
  }
  if (t.fase === 'finale') {
    return { chiave: k, emoji: '🏁', titolo: `Finale: siete in ${viviUids().length}`, righe: [`Se <strong>tutti</strong> scelgono ${G.EMOJI_CIELO} Finiamo qui, la partita finisce.`, 'Se anche uno solo vuole continuare, lo si dice a tutti e si vota chi espellere.', 'Vincono i Traditori se ne resta almeno uno.'] };
  }
  if (t.fase === 'finaleVoto') {
    return { chiave: k, emoji: '🗳️', titolo: 'Si vota chi espellere', righe: [a?.chi ? `${a.chi.map(chiDi).join(', ')} ${a.chi.length > 1 ? 'vogliono' : 'vuole'} continuare.` : 'Qualcuno vuole continuare.', 'Esce il più votato, senza rivelare il ruolo.', 'Poi si sceglie di nuovo se finire.'] };
  }
  return null;
}

// ---------- viste ----------
const vistaLogin = () => schermo({
  classe: 'centrato',
  corpo: `<div class="login">
    <div class="logo">🐺</div>
    <p class="muted centro">Il gioco di bluff per le serate con gli amici.</p>
    <button class="primary full" data-action="login">Entra con Google</button>
    <p class="oppure">oppure</p>
    <button class="full" data-action="ospite">Entra come ospite</button>
    <p class="nota">Da ospite non entri in classifica (puoi collegare Google dopo) e perdi il profilo se cancelli i dati del browser.</p>
  </div>`,
  azioni: '<p class="discreto"><button class="link" data-action="rete-apri">📴 Senza internet? Gioca senza account</button></p>',
});

function listaStanze() {
  const stanze = S.stanze.map((r) => {
    const n = Object.keys(r.players ?? {}).length;
    const dentro = !!r.players?.[S.user?.uid];
    const stato = { playing: 'partita in corso', ended: 'tra una partita e l\'altra' }[r.status] ?? 'in attesa';
    const bottone = dentro
      ? `<button class="primary" data-action="entra" data-id="${esc(r.id)}">Rientra</button>`
      : `<button data-action="entra" data-id="${esc(r.id)}" ${n >= T.MAX || r.status === 'playing' ? 'disabled' : ''}>Entra</button>`;
    return `<li><div><strong>${esc(r.name)}</strong><br><span class="muted piccolo">👥 ${n}${r.modalita === 'traditori' && n >= T.MIN ? ' · 😈 Traditori' : ''} · ${stato}${dentro ? ' · ci sei dentro' : ''}</span></div>
      ${bottone}</li>`;
  }).join('');
  return stanze ? `<ul class="list">${stanze}</ul>` : '<p class="vuoto">Nessuna stanza aperta.<br>Creane una e fai entrare gli amici!</p>';
}

function vistaClassifica() {
  const c = S.classifiche;
  if (!c) return schermo({ titolo: '🏆 Classifiche', corpo: '<p class="muted">Carico le partite…</p>', azioni: '<button class="full" data-action="indietro">← Torna alle stanze</button>' });
  const blocco = (titolo, sottotitolo, righe, valore) => `
    <h3>${titolo}</h3>
    <section class="panel">
      <p class="muted piccolo">${sottotitolo}</p>
      ${righe.length ? `<ol class="classifica">${righe.map((s) => `<li><span>${esc(s.nome)}</span><strong>${valore(s)}</strong></li>`).join('')}</ol>`
        : '<p class="muted">Ancora nessuno.</p>'}
    </section>`;
  return schermo({
    titolo: '🏆 Classifiche',
    sotto: 'Gli ospiti non entrano in classifica: per comparire entra con Google.',
    corpo: `
    ${blocco('⭐ Più punti', 'Punti totali: 10 a chi vince, più bonus e malus personali', c.punti ?? [], (s) => `${s.punti} <small>in ${s.giocate} partite</small>`)}
    ${blocco('🥇 Miglior giocatore', 'Partite vinte', c.migliore, (s) => `${s.vinte} <small>(${s.percVinte}% di ${s.giocate})</small>`)}
    ${blocco('🔪 Miglior assassino', 'Vittorie da Assassino', c.assassino, (s) => `${s.vinteAssassino} <small>su ${s.giocateAssassino}</small>`)}
    ${blocco('🤡 Miglior mitomane', 'Vittorie da Mitomane', c.mitomane, (s) => `${s.vinteMitomane} <small>su ${s.giocateMitomane}</small>`)}
    ${blocco('🎯 Fiuto migliore', 'Voti giusti da buono (almeno 3 voti)', c.fiuto, (s) => `${s.percGiusti}% <small>di ${s.votiDaBuono}</small>`)}
    ${blocco('🙈 Peggior giocatore', 'Voti sbagliati da buono (almeno 3 voti)', c.peggiore, (s) => `${s.percSbagliati}% <small>di ${s.votiDaBuono}</small>`)}
    ${S.classificheLocali ? '<p class="muted">📴 Sei senza campo: classifiche calcolate con le partite salvate su questo telefono.</p>' : ''}`,
    azioni: '<button class="full" data-action="indietro">← Torna alle stanze</button>',
  });
}

function vistaHome() {
  const offline = !navigator.onLine;
  return schermo({
    titolo: `Ciao, ${esc(S.nome || 'giocatore')} 👋`,
    sotto: offline ? '📴 Sei senza campo: le stanze online torneranno con internet. Puoi creare una stanza senza internet.'
      : 'Entra nella stanza dei tuoi amici, oppure creane una.',
    corpo: `<h3>Stanze aperte</h3><section class="panel" id="lista-stanze">${listaStanze()}</section>
      ${S.user?.isAnonymous && !S.user.locale ? '<p class="discreto"><button class="link" data-action="collega">🔗 Sei ospite: collega Google per entrare in classifica</button></p>' : ''}`,
    azioni: '<button class="primary full grande" data-action="crea-apri">＋ Crea stanza</button>',
  });
}

function vistaLobby() {
  const r = S.room;
  const uids = Object.keys(r.players);
  const n = uids.length;
  const trOn = traditoriScelti();
  const ok = trOn || G.puoIniziare(n);
  const perche = n < G.MIN_GIOCATORI ? `Servono almeno ${G.MIN_GIOCATORI} giocatori: ne mancano ${G.MIN_GIOCATORI - n}.`
    : `La partita classica arriva a ${G.MAX_GIOCATORI} giocatori: con più gente si gioca solo a Traditori.`;
  const capo = esc(r.players[r.hostUid]?.nome ?? 'il capo stanza');
  const chips = uids.map((u) => `<span class="chip ${online(u) ? '' : 'spento'} ${u === S.user.uid ? 'io' : ''}">${u === r.hostUid ? '👑 ' : ''}${esc(r.players[u].nome)}</span>`).join('');
  return schermo({
    titolo: 'Sala d\'attesa',
    destra: `👥 ${n}`,
    sotto: sonoHost() ? (ok ? 'Ci siete tutti? Premi <strong>Avvia</strong>.' : perche) : `Aspetta: ${capo} avvia la partita quando ci siete tutti.`,
    corpo: `<section class="panel"><div class="chips">${chips}</div>
        <p class="muted piccolo">${trOn ? `😈 Traditori: da ${T.MIN_TRADITORI} a ${T.MAX_TRADITORI}, nessuno sa quanti` : `🃏 ${n + G.CARTE_EXTRA} carte: una a testa, ${G.CARTE_EXTRA} scartate`}</p></section>
      ${sceltaTraditori(n)}
      ${sceltaTimer(r)}
      ${bottoneTelefoni()}`,
    azioni: sonoHost()
      ? `<button class="primary full grande" data-action="avvia" ${ok ? '' : 'disabled'}>${trOn ? '😈 Avvia i Traditori' : '▶️ Avvia partita'}</button>`
      : '<div class="attesa"><span class="puntini"></span> In attesa del capo stanza</div>',
  });
}

// Se hai già guardato la carta di questo round (resta anche ricaricando la pagina).
const cartaVista = () => sessionStorage.getItem('lupussino.carta') === `${S.roomId}:${S.room?.round}`;
const PASSI_CLASSICA = ['🂠 Carta', '🗣️ Discuti', '🗳️ Vota', '🏆 Risultato'];

function vistaFuoriPartita(testo) {
  return schermo({
    titolo: 'Partita in corso',
    sotto: testo,
    corpo: '<div class="vuoto"><span class="vuoto-emoji">⏳</span>Entrerai dalla prossima partita.</div>',
    azioni: '<button class="full" data-action="esci">🚪 Esci dalla stanza</button>',
  });
}

function vistaPartita() {
  const r = S.room;
  if (!r.inGioco?.[S.user.uid]) return vistaFuoriPartita('State giocando senza di te: aspetta la fine.');
  const m = S.mano;
  const carta = !m
    ? '<div class="carta coperta">Distribuzione carte…</div>'
    : S.coperta
      ? `<div class="carta coperta" data-action="gira"><div class="carta-dorso">🂠</div><div>${cartaVista() ? 'Tocca per rivedere la tua carta' : '<strong>Tocca per vedere la tua carta</strong>'}</div></div>`
      : `<div class="carta scoperta ${m.squadra}" data-action="gira">
          <div class="ruolo">${pillola(m.ruolo, m.ruolo, 'grande')}</div>
          <div class="squadra">${m.squadra}</div>
          ${m.evidenza ? `<div class="evidenza">${esc(m.evidenza)}</div>` : ''}<div>${esc(m.info)}</div>
          <p class="muted" style="margin-top:12px">Tocca per coprire</p>
        </div>`;

  const uids = Object.keys(r.inGioco ?? {});
  const votanti = uids.filter((u) => r.voted?.[u]).length;
  const chiuso = votoChiuso();
  const vista = cartaVista();
  const passo = !vista && !S.mioVoto ? 0 : S.mioVoto ? 2 : 1;
  const sotto = chiuso ? `⏰ <strong>Tempo scaduto.</strong> ${S.mioVoto ? `Hai votato <strong>${esc(nomeDi(S.mioVoto))}</strong>.` : 'Non hai votato: vale come cielo.'}`
    : passo === 0 ? 'Tocca la carta e guarda il tuo ruolo <strong>senza farlo vedere</strong>.'
      : passo === 1 ? 'Discutete a voce: chi è l\'assassino? Quando hai deciso premi <strong>Vota</strong>.'
        : `Hai votato <strong>${esc(nomeDi(S.mioVoto))}</strong>. Puoi cambiare idea finché il voto è aperto.`;
  const stato = votanti === uids.length && !chiuso ? '<span class="ok">Hanno votato tutti: pochi secondi per cambiare idea…</span>' : `🗳️ ${votanti} su ${uids.length} hanno votato`;
  const azioni = chiuso ? '<p class="muted piccolo">In attesa del risultato…</p>'
    : S.mioVoto ? `<button class="full" data-action="cambia-voto">✏️ Cambia voto</button>`
      : '<button class="primary full grande" data-action="vota-apri">🗳️ Vota</button>';

  return schermo({
    passi: barraPassi(PASSI_CLASSICA, passo),
    timer: barraTimer(r.fineVoto, r.durataVoto),
    titolo: `Partita ${r.round}`,
    sotto,
    corpo: carta,
    azioni: `<p class="muted piccolo stato">${stato}</p>${azioni}`,
  });
}

// Scelta del voto nella partita classica: nomi in griglia, cielo staccato, conferma in fondo.
function foglioVoto() {
  const r = S.room;
  if (r?.status !== 'playing' || r.tr || votoChiuso() || !r.inGioco?.[S.user.uid] || (S.mioVoto && !S.cambiando)) return null;
  const uids = Object.keys(r.inGioco).filter((u) => u !== S.user.uid);
  const b = (u, testo) => `<button data-action="scegli" data-uid="${esc(u)}" class="${S.scelta === u ? 'scelto' : ''}">${testo}</button>`;
  return `<h2>Chi è l'assassino?</h2>
    <p class="muted piccolo">Contano solo i voti dei buoni. Non puoi votare te stesso.</p>
    <div class="voti">${uids.map((u) => b(u, esc(r.inGioco[u]))).join('')}</div>
    <div class="voti-cielo">${b(G.CIELO, `${G.EMOJI_CIELO} Cielo: nessun assassino`)}</div>
    <button class="primary full grande" data-action="conferma" ${S.scelta ? '' : 'disabled'}>${S.scelta ? `Vota ${esc(nomeDi(S.scelta))}` : 'Tocca un nome'}</button>`;
}

function vistaRisultato() {
  const r = S.room;
  const res = r.result;
  if (!res) return schermo({ corpo: '<p class="muted">Calcolo del risultato…</p>' });
  return schermo({
    passi: barraPassi(PASSI_CLASSICA, 3),
    corpo: tabellaRisultato(res, nomeDi),
    azioni: `<div class="riga-bottoni"><button data-action="dettagli">📊 Punti</button><button data-action="menu-classifica">🏆 Classifica</button></div>
      ${sonoHost() ? '<button class="primary full grande" data-action="nuova">🔄 Nuova partita</button>'
    : '<div class="attesa"><span class="puntini"></span> Il capo stanza avvia la prossima</div>'}`,
  });
}

// Il capo sceglie il timer prima di avviare; gli altri lo vedono. Senza scelta vale 10 minuti, 0 = spento.
const TIMER_DEFAULT = 10;
const minutiTimer = (r) => r?.timer ?? TIMER_DEFAULT;
function sceltaTimer(r) {
  const m = minutiTimer(r);
  if (!sonoHost()) return m ? `<p class="muted">⏱️ Timer di discussione: ${m} min, poi il voto si chiude (chi non ha votato va al cielo).</p>` : '';
  return `<section class="panel timer-scelta">
    <label><input type="checkbox" data-change="timer-attivo" ${m ? 'checked' : ''}><span>⏱️ Timer di discussione</span><output id="timer-valore">${m ? `${m} min` : 'spento'}</output></label>
    ${m ? `<input type="range" min="1" max="20" step="1" value="${m}" data-change="timer" aria-label="Minuti di discussione">` : ''}</section>`;
}

const conSegno = (n) => (n > 0 ? `+${n}` : `${n}`);

// Punti accumulati nella stanza da quando è stata aperta, aggiornati in diretta a ogni fine partita.
function classificaStanza(classifica) {
  const righe = G.ordinaClassifica(classifica);
  const corpo = righe.length
    ? `<ol class="classifica">${righe.map((r) => `<li><span>${esc(r.nome)}</span><strong>${r.punti} <small>pt · ${r.vinte}/${r.partite} vinte</small></strong></li>`).join('')}</ol>`
    : '<p class="muted">Ancora nessuna partita finita in questa stanza.</p>';
  return `<h2>🏆 Classifica della stanza</h2>${corpo}`;
}

// Banner, ruoli e voti di tutti: uguale online e senza campo. Punti, curiosità e scarti stanno nei dettagli.
function tabellaRisultato(res, nomeDi) {
  // Una riga per giocatore: emoji del suo ruolo e nome → emoji e nome del giocatore votato (solo per i buoni).
  const chi = (uid) => (uid === G.CIELO ? `<span class="pill cielo">${G.EMOJI_CIELO} Cielo</span>` : pillola(res.ruoli?.[uid], nomeDi(uid)));
  const righe = Object.keys(res.ruoli ?? {}).map((u) => {
    const esito = res.dettaglio?.[u];
    const segno = esito === true ? '<span class="ok">✓</span>' : esito === false ? '<span class="ko">✗</span>' : '';
    const coppa = Object.values(res.vincitori ?? {}).includes(u) ? '🏆' : '';
    const buono = G.RUOLI[res.ruoli[u]] && G.squadraDi(res.ruoli[u]) === G.BUONI; // i voti dei cattivi non contano: non si mostrano
    return `<li class="voto-riga">
        <div class="voto-chi">${chi(u)}<small>${coppa} ${esc(res.ruoli[u])}${res.punti?.[u] ? ` · <strong>${conSegno(res.punti[u].totale)}</strong>` : ''}</small></div>
        ${buono ? `<span class="freccia">➜</span>
        <div class="voto-chi">${res.voti?.[u] ? chi(res.voti[u]) : '<span class="muted">nessun voto</span>'}${res.automatici?.[u] ? '<small class="muted" title="Tempo scaduto: voto automatico">⏰ tempo scaduto</small>' : ''}</div>` : '<span></span><span></span>'}
        <span class="segno">${segno}</span></li>`;
  }).join('');
  const nessunAssassino = !Object.values(res.ruoli ?? {}).some(G.isAssassino);
  return `
    <div class="banner ${res.vincitore}">${res.vincitore === G.PAREGGIO ? 'Pareggio: non vince nessuno' : `Vincono i ${res.vincitore}!`}</div>
    <p class="muted piccolo centro">Voti dei buoni: ${res.giusti} giusti, ${res.sbagliati} sbagliati${res.votiMitomane ? ` (di cui ${res.votiMitomane} al Mitomane)` : ''}${nessunAssassino ? '. Non c\'erano assassini: il voto giusto era il cielo.' : ''}</p>
    <section class="panel compatto"><ul class="list">${righe}</ul></section>`;
}

function dettagliRisultato(res, nomeDi) {
  return `<h2>📊 Punti e curiosità</h2>
    ${res.punti ? `<ul class="list">${Object.keys(res.ruoli ?? {}).map((u) => `<li><span>${esc(nomeDi(u))}</span>
      <span class="muted" style="text-align:right">${Object.values(res.punti[u]?.voci ?? {}).map((v) => `${esc(v.m)} ${conSegno(v.p)}`).join('<br>') || 'nessun punto'}</span></li>`).join('')}</ul>` : ''}
    ${Object.values(res.fatti ?? {}).length ? `<h3>💡 Lo sapevi?</h3><ul class="fatti">${Object.values(res.fatti).map((f) => `<li>${esc(f)}</li>`).join('')}</ul>` : ''}
    <p class="muted">Carte scartate: ${Object.values(res.scarti ?? {}).map((c) => pillola(c, c, 'piccola')).join(' ')}</p>
    <button class="full" data-action="foglio-chiudi">Chiudi</button>`;
}

// Mazzo del round (o quello che uscirebbe col numero attuale di giocatori), raggruppato per ruolo.
function apriMazzo() {
  if (S.room && (S.room.tr || traditoriScelti() || S.room.result?.modalita === 'traditori')) return mostraRegole(); // ai Traditori non c'è mazzo
  if (S.off) {
    const n = S.off.fase === 'setup' ? Object.keys(S.off.giocatori).length : S.off.ordine.length;
    return mostraMazzo(n, S.off.fase === 'setup' ? `Con ${n} giocatori il mazzo sarebbe` : `Mazzo di questa partita (${n} giocatori)`);
  }
  const r = S.room;
  const n = r.status === 'lobby' ? Object.keys(r.players ?? {}).length : (r.nGiocatori ?? Object.keys(r.inGioco ?? {}).length);
  mostraMazzo(n, r.status === 'lobby' ? `Con ${n} giocatori il mazzo sarebbe` : `Mazzo di questo round (${n} giocatori)`);
}

function mostraMazzo(n, titolo) {
  const mazzo = G.CONFIGURAZIONI[n];
  const conta = {};
  for (const c of mazzo ?? []) conta[c] = (conta[c] ?? 0) + 1;
  const righe = Object.entries(conta).map(([ruolo, k]) => `<li>
      ${pillola(ruolo)}
      <span class="${G.squadraDi(ruolo) === G.BUONI ? 'ok' : 'ko'}">${k > 1 ? `×${k} · ` : ''}${G.squadraDi(ruolo)}</span></li>`).join('');
  const $d = document.createElement('dialog');
  $d.className = 'mazzo';
  $d.innerHTML = mazzo
    ? `<h2>${titolo}</h2><ul class="list">${righe}</ul>
       <p class="muted">${mazzo.length} carte: una a testa e ${G.CARTE_EXTRA} scartate a caso, quindi qualche ruolo potrebbe non essere in gioco.</p>
       <button class="primary full" data-chiudi>Chiudi</button>
       <p class="discreto"><button class="link" data-action="regole">📖 Regole e punti</button></p>`
    : `<p>Servono da ${G.MIN_GIOCATORI} a ${G.MAX_GIOCATORI} giocatori.</p><button class="full" data-chiudi>Chiudi</button>`;
  $d.addEventListener('click', (e) => { if (e.target === $d || e.target.closest('[data-chiudi]')) $d.close(); });
  $d.addEventListener('close', () => $d.remove());
  document.body.append($d);
  $d.showModal();
}

// Animazione a schermo intero sulla squadra vincente, una volta per round.
function festeggia(chiave, result, sotto) {
  if (festeggia.fatto === chiave) return;
  festeggia.fatto = chiave;
  const { vincitore } = result;
  const testi = result.modalita === 'traditori' ? {
    [G.BUONI]: ['Vincono i Fedeli!', T.EMOJI[T.FEDELE]],
    [G.CATTIVI]: ['Vincono i Traditori!', T.EMOJI[T.TRADITORE]],
  } : {
    [G.BUONI]: ['Vincono i buoni!', '⚖️'],
    [G.CATTIVI]: ['Vincono i cattivi!', '🔪'],
    [G.PAREGGIO]: ['Pareggio!', '🤝'],
  };
  const [testo, emoji] = testi[vincitore] ?? ['Fine partita', '🎲'];
  const $festa = document.createElement('div');
  $festa.className = `festa ${vincitore}`;
  const pioggia = Array.from({ length: 24 }, () =>
    `<span class="goccia" style="left:${Math.random() * 100}%;animation-delay:${(Math.random() * 0.8).toFixed(2)}s">${emoji}</span>`).join('');
  $festa.innerHTML = `${pioggia}<div class="festa-testo"><div class="festa-emoji">${emoji}</div>${testo}<small>${sotto}</small></div>`;
  $festa.addEventListener('click', () => $festa.remove());
  $festa.addEventListener('animationend', (e) => { if (e.target === $festa) $festa.remove(); });
  document.body.append($festa);
}

// ---------- senza campo: un solo telefono che passa di mano ----------
// Niente rete: il telefono mescola, ognuno guarda la sua carta e vota di nascosto, poi il risultato.
// Le partite finite restano in coda sul telefono e vanno nel database appena torna internet.


const nomiVincitori = (res, nome) => (res.vincitore === G.PAREGGIO ? 'Non vince nessuno'
  : Object.values(res.vincitori ?? {}).map((u) => esc(nome(u))).join(', ') || 'Nessuno a cui dare i punti');

function salvaOff() { O.salvaPartita(S.off); render(); }

function apriOffline() {
  const giocatori = {};
  const ospiti = {};
  for (const g of O.ultimi()) { giocatori[g.id] = g.nome; if (g.ospite) ospiti[g.id] = true; }
  if (S.user && !giocatori[S.user.uid] && Object.keys(giocatori).length < G.MAX_GIOCATORI) {
    giocatori[S.user.uid] = S.nome;
    if (S.user.isAnonymous) ospiti[S.user.uid] = true;
  }
  S.off = { fase: 'setup', giocatori, ospiti };
  salvaOff();
}

function chiudiOffline() {
  if (!['setup', 'fine'].includes(S.off.fase) && !confirm('Interrompere la partita senza campo? Non verrà salvata.')) return;
  S.off = null;
  O.salvaPartita(null);
  render();
}

function aggiungiOff(id, nome) {
  const o = S.off;
  if (Object.keys(o.giocatori).length >= G.MAX_GIOCATORI) return toast(`Massimo ${G.MAX_GIOCATORI} giocatori.`);
  nome = nome.trim().slice(0, 20);
  if (!nome) return;
  if (Object.values(o.giocatori).some((n) => n.toLowerCase() === nome.toLowerCase())) return toast(`C'è già un giocatore di nome ${nome}.`);
  if (!id) { id = O.nuovoId('ospite'); o.ospiti[id] = true; } // nome nuovo: ospite, fuori classifica
  o.giocatori[id] = nome;
  salvaOff();
}

function togliOff(id) {
  delete S.off.giocatori[id];
  delete S.off.ospiti[id];
  salvaOff();
}

function distribuisciOff() {
  const o = S.off;
  const ordine = G.mescola(Object.keys(o.giocatori)); // anche l'ordine di passaggio è casuale
  if (!G.puoIniziare(ordine.length)) return toast(`Servono da ${G.MIN_GIOCATORI} a ${G.MAX_GIOCATORI} giocatori.`);
  O.salvaUltimi(ordine.map((id) => ({ id, nome: o.giocatori[id], ospite: !!o.ospiti[id] })));
  const { assegnazioni, scarti } = G.distribuisci(ordine);
  Object.assign(o, {
    id: O.nuovoId('offline'), fase: 'carte', ordine, assegnazioni, scarti,
    mani: G.informazioni(assegnazioni, scarti, o.giocatori),
    indice: 0, mostra: false, voti: {}, cambi: {}, tempi: {}, scelta: null, cambiOra: 0,
    iniziatoIl: Date.now(), result: null, sincronizzata: false,
  });
  salvaOff();
}

// "Sono X": il giocatore di turno ha il telefono in mano.
function eccomiOff() {
  const o = S.off;
  Object.assign(o, { mostra: true, sceltaOra: Date.now() });
  const chi = o.ordine?.[o.indice];
  if (o.fase === 'voto' && o.voti[chi]) Object.assign(o, { scelta: o.voti[chi], cambiOra: o.cambi[chi] ?? 0 }); // sta cambiando voto
  salvaOff();
}

function passaOff() {
  const o = S.off;
  o.mostra = false;
  if (o.indice < o.ordine.length - 1) o.indice++;
  else Object.assign(o, { fase: 'discussione', indice: 0 });
  salvaOff();
}

function sbirciaOff(id) {
  Object.assign(S.off, { fase: 'sbircia', chi: id, mostra: false });
  salvaOff();
}

function scegliOff(bersaglio) {
  const o = S.off;
  if (o.scelta === bersaglio) return;
  if (o.scelta) o.cambiOra++;
  o.scelta = bersaglio;
  salvaOff();
}

function votaOff() {
  const o = S.off;
  const chi = o.ordine[o.indice];
  if (!o.scelta) return;
  o.voti[chi] = o.scelta;
  o.cambi[chi] = o.cambiOra;
  o.tempi[chi] = Date.now() - o.sceltaOra; // tempo passato col telefono in mano prima di confermare
  Object.assign(o, { scelta: null, cambiOra: 0, mostra: false });
  // dopo l'ultimo voto (o dopo un voto cambiato) si va alla schermata "hanno votato tutti"
  o.indice = o.ritorno || o.indice >= o.ordine.length - 1 ? o.ordine.length : o.indice + 1;
  o.ritorno = false;
  salvaOff();
}

// Dalla schermata finale: il telefono torna a chi vuole cambiare il voto già dato.
function ricambiaOff(uid) {
  Object.assign(S.off, { indice: S.off.ordine.indexOf(uid), ritorno: true, mostra: false });
  salvaOff();
}

function concludiOff() {
  const o = S.off;
  const esito = G.esitoVoto(o.assegnazioni, o.voti);
  const ospiti = Object.fromEntries(o.ordine.filter((u) => o.ospiti[u]).map((u) => [u, true]));
  const partita = {
    roomId: 'offline', round: 1, offline: true,
    ...esito, ruoli: o.assegnazioni, scarti: o.scarti, voti: o.voti, cambi: o.cambi, tempi: o.tempi, ospiti,
    giocatori: Object.fromEntries(o.ordine.map((u) => [u, o.giocatori[u]])), finitaIl: Date.now(),
  };
  partita.punti = G.punteggi(o.assegnazioni, o.voti, esito);
  G.bonusSerie(partita.punti, o.classifica, esito.vincitori);
  o.classifica = G.aggiungiAllaClassifica(o.classifica, partita);
  o.result = { ...partita, fatti: G.curiosita(partita, O.storico()) };
  o.fase = 'fine';
  O.accoda(o.id, partita);
  salvaOff();
  sincronizza();
}

function vistaOffline() {
  const o = S.off;
  const nome = (u) => (u === G.CIELO ? `${G.EMOJI_CIELO} Cielo` : o.giocatori[u] ?? '???');
  const PASSI = ['🂠 Carte', '🗣️ Discuti', '🗳️ Vota', '🏆 Risultato'];
  const carta = (u) => {
    const m = o.mani[u];
    return `<div class="carta scoperta ${m.squadra}">
        <div class="ruolo">${pillola(m.ruolo, m.ruolo, 'grande')}</div>
        <div class="squadra">${m.squadra}</div>
        ${m.evidenza ? `<div class="evidenza">${esc(m.evidenza)}</div>` : ''}<div>${esc(m.info)}</div>
      </div>`;
  };
  const passa = (u) => `
    <section class="panel passa">
      <p class="muted">Passa il telefono a</p>
      <p class="passa-nome">${esc(nome(u))}</p>
      <p class="muted">Gli altri non guardano!</p>
    </section>`;
  const bottonePassa = (u, azione, testo) => `<button class="primary full grande" data-action="${azione}">Sono ${esc(nome(u))}: ${testo}</button>`;

  if (o.fase === 'setup') {
    const dentro = Object.keys(o.giocatori);
    const n = dentro.length;
    const conosciuti = Object.entries({ ...O.amici(), ...Object.fromEntries(O.ultimi().map((g) => [g.id, g.nome])) })
      .filter(([id, nm]) => !o.giocatori[id] && !dentro.some((d) => o.giocatori[d].toLowerCase() === String(nm).toLowerCase()))
      .sort((a, b) => a[1].localeCompare(b[1]));
    return schermo({
      titolo: 'Chi gioca?',
      destra: `👥 ${n}/${G.MAX_GIOCATORI}`,
      sotto: 'Un solo telefono che passa di mano, senza internet. Aggiungi i giocatori e distribuisci le carte.',
      corpo: `<section class="panel">
          ${n ? `<div class="chips">${dentro.map((u) => `<button class="chip" data-action="off-togli" data-uid="${esc(u)}" title="Togli">${esc(o.giocatori[u])}${o.ospiti[u] ? ' · ospite' : ''} ✕</button>`).join('')}</div>`
    : '<p class="muted">Nessuno ancora.</p>'}
          <form data-form="off-nuovo" class="row" style="margin-top:12px"><input name="nome" placeholder="Nuovo giocatore" maxlength="20" required><button>Aggiungi</button></form>
        </section>
        ${conosciuti.length ? `<h3>Amici già visti</h3><section class="chips">${conosciuti.map(([id, nm]) =>
    `<button class="chip" data-action="off-aggiungi" data-uid="${esc(id)}" data-nome="${esc(nm)}">+ ${esc(nm)}</button>`).join('')}</section>` : ''}
        <p class="muted piccolo">Gli amici già visti online finiscono in classifica quando la partita viene caricata; i nomi nuovi contano come ospiti.</p>`,
      azioni: `<button class="primary full grande" data-action="off-via" ${G.puoIniziare(n) ? '' : 'disabled'}>🂠 Distribuisci ${n + G.CARTE_EXTRA > G.CARTE_EXTRA ? `${n + G.CARTE_EXTRA} carte` : 'le carte'}</button>
        ${G.puoIniziare(n) ? '' : `<p class="muted piccolo stato">Servono da ${G.MIN_GIOCATORI} a ${G.MAX_GIOCATORI} giocatori.</p>`}`,
    });
  }

  if (o.fase === 'carte') {
    const u = o.ordine[o.indice];
    const ultimo = o.indice === o.ordine.length - 1;
    return schermo({
      passi: barraPassi(PASSI, 0),
      titolo: `Carte: ${o.indice + 1} di ${o.ordine.length}`,
      sotto: o.mostra ? 'Guarda la tua carta e ricordala. Poi copri e passa il telefono.' : `Dai il telefono a <strong>${esc(nome(u))}</strong>.`,
      corpo: o.mostra ? carta(u) : passa(u),
      azioni: o.mostra
        ? `<button class="primary full grande" data-action="off-passa">${ultimo ? 'Fatto: copri e si discute' : `Fatto: copri e passa a ${esc(nome(o.ordine[o.indice + 1]))}`}</button>`
        : bottonePassa(u, 'off-eccomi', 'mostra la mia carta'),
    });
  }

  if (o.fase === 'sbircia') {
    return schermo({
      passi: barraPassi(PASSI, 1),
      titolo: 'Rivedi la carta',
      corpo: o.mostra ? carta(o.chi) : passa(o.chi),
      azioni: o.mostra ? '<button class="primary full grande" data-action="off-discuti">Fatto: copri</button>'
        : `${bottonePassa(o.chi, 'off-eccomi', 'mostra la mia carta')}<button class="full" data-action="off-discuti">Annulla</button>`,
    });
  }

  if (o.fase === 'discussione') {
    return schermo({
      passi: barraPassi(PASSI, 1),
      titolo: '🗣️ Discutete',
      sotto: 'Tutti hanno visto la carta. Accusate, difendetevi, bluffate. Quando siete pronti si vota passando il telefono.',
      corpo: `<div class="vuoto"><span class="vuoto-emoji">🗣️</span>Primo a votare: <strong>${esc(nome(o.ordine[0]))}</strong></div>
        <h3>Qualcuno ha dimenticato la carta?</h3>
        <section class="chips">${o.ordine.map((u) => `<button class="chip" data-action="off-sbircia" data-uid="${esc(u)}">👁 ${esc(nome(u))}</button>`).join('')}</section>`,
      azioni: '<button class="primary full grande" data-action="off-vota">🗳️ Inizia il voto</button>',
    });
  }

  if (o.fase === 'voto') {
    const u = o.ordine[o.indice];
    if (o.indice >= o.ordine.length) {
      return schermo({
        passi: barraPassi(PASSI, 2),
        titolo: '🗳️ Hanno votato tutti',
        sotto: 'Qualcuno vuole cambiare voto? Altrimenti scoprite il risultato.',
        corpo: `<section class="chips">${o.ordine.map((x) => `<button class="chip" data-action="off-ricambia" data-uid="${esc(x)}">✏️ ${esc(nome(x))}</button>`).join('')}</section>`,
        azioni: '<button class="primary full grande" data-action="off-risultato">🏆 Mostra il risultato</button>',
      });
    }
    if (!o.mostra) {
      return schermo({ passi: barraPassi(PASSI, 2), titolo: `Voto: ${o.indice + 1} di ${o.ordine.length}`, sotto: `Dai il telefono a <strong>${esc(nome(u))}</strong>.`, corpo: passa(u), azioni: bottonePassa(u, 'off-eccomi', 'voglio votare') });
    }
    const bottone = (b, testo) => `<button data-action="off-scegli" data-uid="${esc(b)}" class="${o.scelta === b ? 'scelto' : ''}">${testo}</button>`;
    return schermo({
      passi: barraPassi(PASSI, 2),
      titolo: `Vota, ${esc(nome(u))}`,
      sotto: 'Chi è l\'assassino? Dopo la conferma lo schermo si copre.',
      corpo: `<div class="voti">${o.ordine.filter((b) => b !== u).map((b) => bottone(b, esc(nome(b)))).join('')}</div>
        <div class="voti-cielo">${bottone(G.CIELO, `${G.EMOJI_CIELO} Cielo: nessun assassino`)}</div>`,
      azioni: `<button class="primary full grande" data-action="off-conferma" ${o.scelta ? '' : 'disabled'}>${o.scelta ? `Conferma: ${esc(nome(o.scelta))}` : 'Tocca un nome'}</button>`,
    });
  }

  // fine
  const caricata = !O.coda()[o.id];
  return schermo({
    passi: barraPassi(PASSI, 3),
    corpo: `${tabellaRisultato(o.result, nome)}
      <p class="muted piccolo">${caricata ? '✅ Partita caricata online: conta per classifiche e curiosità.'
    : '💾 Partita salvata sul telefono: verrà caricata online appena torna internet (con il login fatto).'}</p>
      <details class="panel"><summary>🏆 Classifica</summary>${classificaStanza(o.classifica)}</details>`,
    azioni: `<div class="riga-bottoni"><button data-action="dettagli-off">📊 Punti</button><button data-action="off-setup">👥 Cambia giocatori</button></div>
      <button class="primary full grande" data-action="off-via">🔄 Nuova partita</button>`,
  });
}

// Carica nel database le partite finite senza campo. Parte all'avvio, al ritorno della rete e a fine partita.
async function sincronizza() {
  const coda = Object.entries(O.coda());
  if (sincronizza.attiva || !S.user || S.user.locale || !navigator.onLine || !coda.length) return;
  sincronizza.attiva = true;
  let fatte = 0;
  try {
    for (const [id, partita] of coda) {
      try {
        await set(ref(dbFirebase, `games/${id}`), { ...partita, hostUid: S.user.uid });
      } catch (e) {
        // già caricata da un tentativo precedente (le regole permettono una sola scrittura)? allora è a posto
        if (!(await get(ref(dbFirebase, `games/${id}`)).catch(() => null))?.exists()) { console.warn('sincronizzazione', id, e); continue; }
      }
      O.togliDallaCoda(id);
      fatte++;
    }
  } finally {
    sincronizza.attiva = false;
  }
  if (fatte) {
    toast(fatte === 1 ? 'Caricata online la partita giocata senza campo ✅' : `Caricate online ${fatte} partite giocate senza campo ✅`);
    render();
  }
}

window.addEventListener('online', () => { sincronizza(); render(); });
window.addEventListener('offline', () => render());

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('service worker', e));
}

// ---------- senza internet, ognuno col suo telefono ----------
// Hotspot (o Wi-Fi senza connessione) + WebRTC: il telefono del capo tiene la stanza (rete.js)
// e gli altri si collegano inquadrando due QR. Le schermate di gioco sono le stesse dell'online.

// Chi non ha mai fatto il login usa un'identità locale, fissa su questo telefono.
function identitaLocale() {
  if (S.user) return;
  let id = localStorage.getItem('lupussino.idLocale');
  if (!id) { id = O.nuovoId('locale'); localStorage.setItem('lupussino.idLocale', id); }
  S.user = { uid: id, isAnonymous: true, locale: true };
}

function preparaNome(nome) {
  nome = String(nome ?? '').trim().slice(0, 20);
  if (!nome) throw new Error('Scrivi il tuo nome.');
  S.nome = nome;
  localStorage.setItem('lupussino.nome', nome);
  identitaLocale();
}

function vistaRete() {
  const salvata = Capo.salvato();
  return schermo({
    titolo: '📡 Senza internet',
    sotto: 'Un telefono a testa, collegati allo stesso hotspot. Servono zero giga.',
    corpo: `<ol class="guida-passi panel">
        <li>Un telefono accende l'<strong>hotspot</strong>, gli altri si collegano a quella rete Wi-Fi.</li>
        <li>Uno crea la stanza e fa da capo: la partita vive sul suo telefono.</li>
        <li>Gli altri premono <strong>Mi unisco</strong> e scambiano due QR col capo.</li>
      </ol>
      <form data-form="rete" id="form-rete" class="stack">
        <label class="muted piccolo" for="nome-rete">Il tuo nome</label>
        <input id="nome-rete" name="nome" value="${esc(S.nome)}" maxlength="20" required>
      </form>
      <p class="muted piccolo">Su iPhone, se il collegamento non parte: Impostazioni → Privacy → Rete locale, e attiva il browser.</p>
      <p class="discreto"><button class="link" data-action="off-apri">📴 Oppure un solo telefono che passa di mano</button>
      ${salvata?.roomId ? '<br><button class="link" data-action="rete-riprendi">↩️ Riprendi la stanza senza internet di prima</button>' : ''}</p>`,
    azioni: `<div class="riga-bottoni"><button form="form-rete" name="come" value="ospite">📷 Mi unisco</button><button class="primary" form="form-rete" name="come" value="capo">👑 Creo la stanza</button></div>
      <button class="link" data-action="rete-indietro">← Indietro</button>`,
  });
}

function bottoneTelefoni() {
  if (!S.rete?.capo) return '';
  const n = S.rete.capo.collegati().length;
  return `<button class="full" data-action="rete-aggiungi">📷 Aggiungi o ricollega un telefono <span class="tag">${n} collegati</span></button>`;
}

function avvisoRete() {
  if (S.rete?.ospite?.connesso === false) {
    return `<section class="panel stack"><p class="ko">Collegamento col capo perso.</p>
      <button class="primary full" data-action="rete-ricollega">📷 Ricollegati al capo</button></section>`;
  }
  return '';
}

// Schermo sempre acceso mentre si è in una stanza o in una partita senza internet.
async function schermoAcceso() {
  const serve = !document.hidden && !!(S.room || S.off || S.rete);
  try {
    if (serve && (!schermoAcceso.blocco || schermoAcceso.blocco.released)) schermoAcceso.blocco = await navigator.wakeLock?.request('screen');
    if (!serve && schermoAcceso.blocco && !schermoAcceso.blocco.released) { await schermoAcceso.blocco.release(); schermoAcceso.blocco = null; }
  } catch { /* non supportato o negato */ }
}

function chiudiRete() {
  const r = S.rete;
  S.rete = null;
  r.capo?.chiudi();
  r.ospite?.chiudi();
  chiudiDialogo();
  db = dbFirebase;
  if (S.user?.locale) S.user = auth.currentUser;
}

async function creaStanzaRete(nome = `Stanza di ${S.nome}`) {
  const capo = new Capo({ uid: S.user.uid });
  S.rete = { capo };
  db = capo;
  capo.alCambio = () => { for (const $b of document.querySelectorAll('[data-action="rete-aggiungi"] .tag')) $b.textContent = `${capo.collegati().length} collegati`; };
  schermoAcceso();
  await creaStanza(nome);
  capo.roomId = S.roomId;
  capo.salva();
}

async function riprendiCapo() {
  const salvata = Capo.salvato();
  identitaLocale();
  if (salvata.albero.rooms?.[salvata.roomId]?.hostUid !== S.user.uid) { Capo.dimentica(); throw new Error('Quella stanza era di un altro account.'); }
  const capo = new Capo({ uid: S.user.uid, albero: salvata.albero, roomId: salvata.roomId });
  S.rete = { capo };
  db = capo;
  capo.alCambio = () => render();
  schermoAcceso();
  // nessuno è ancora collegato: tutti offline finché non rientrano col QR
  const offline = {};
  for (const uid of Object.keys(salvata.albero.rooms[salvata.roomId].players ?? {})) if (uid !== S.user.uid) offline[`rooms/${salvata.roomId}/players/${uid}/online`] = false;
  await update(ref(db), offline);
  osservaStanza(salvata.roomId);
}

// Finestra sopra il gioco per QR e fotocamera: i render del gioco non la toccano.
function dialogo(html) {
  dialogo.scanner?.ferma();
  let $d = document.querySelector('dialog.rete');
  if (!$d) {
    $d = document.createElement('dialog');
    $d.className = 'mazzo rete';
    $d.addEventListener('close', () => { dialogo.scanner?.ferma(); $d.remove(); });
    document.body.append($d);
    $d.showModal();
  }
  $d.innerHTML = `${html}<button class="full" data-action="rete-annulla" style="margin-top:8px">Annulla</button>`;
  return $d;
}
function chiudiDialogo() { document.querySelector('dialog.rete')?.close(); }

const mostraQr = (testo, codice) => `<p>${testo}</p><div class="qr">${P.qrSvg(codice)}</div>
  <details><summary class="muted">Codice da copiare</summary><code class="codice">${esc(codice)}</code></details>`;

// Legge un QR con la fotocamera (o un codice incollato, per chi non ha fotocamera).
function inquadra(testo) {
  dialogo(`<p>${testo}</p><video class="cam" playsinline muted></video>
    <details><summary class="muted">Non funziona la fotocamera? Incolla il codice</summary>
    <form data-form="rete-codice"><textarea name="codice" rows="3"></textarea><button class="full">Usa il codice</button></form></details>`);
  return new Promise((ok, no) => {
    dialogo.codice = ok;
    dialogo.scanner = P.leggiQr(document.querySelector('dialog.rete video'));
    dialogo.scanner.letto.then((c) => c && ok(c), (e) => { console.warn(e); toast('Fotocamera non disponibile: incolla il codice.'); });
    document.querySelector('dialog.rete').addEventListener('close', () => no(new Error('annullato')), { once: true });
  });
}

const aperto = (canale, ms = 15000) => new Promise((ok, no) => {
  if (canale.readyState === 'open') return ok();
  const t = setTimeout(() => no(new Error('Collegamento non riuscito. Siete sulla stessa rete Wi-Fi o hotspot?')), ms);
  canale.addEventListener('open', () => { clearTimeout(t); ok(); }, { once: true });
});

// Capo: inquadra il QR del nuovo telefono, mostra il proprio, e il canale passa a rete.js.
async function aggiungiTelefono() {
  try {
    const offerta = await inquadra('Inquadra il QR sul telefono di chi entra.');
    dialogo('<p class="muted">Preparo la risposta…</p>');
    const r = await P.rispondi(offerta);
    dialogo(mostraQr('Ora fai inquadrare questo QR all\'altro telefono.', r.codice));
    const canale = await r.canale;
    S.rete?.capo?.collega(canale);
    await aperto(canale);
    chiudiDialogo();
    toast('Telefono collegato ✅');
  } catch (e) {
    if (e.message !== 'annullato') { chiudiDialogo(); toast(e.message); }
  }
}

// Ospite: mostra il proprio QR, inquadra quello del capo, poi entra nella stanza come online.
async function uniscitiRete() {
  if (!S.rete) S.rete = {};
  schermoAcceso();
  try {
    dialogo('<p class="muted">Preparo il QR…</p>');
    // con la fotocamera autorizzata alcuni browser usano l'indirizzo vero, che collega meglio
    try { (await navigator.mediaDevices.getUserMedia({ video: true })).getTracks().forEach((t) => t.stop()); } catch { /* pazienza */ }
    const o = await P.creaOfferta();
    dialogo(`${mostraQr('1. Fai inquadrare questo QR al capo.', o.codice)}
      <button class="primary full" data-action="rete-leggi-capo">2. Fatto: inquadra il QR del capo</button>`);
    await new Promise((ok, no) => {
      dialogo.avanti = ok;
      document.querySelector('dialog.rete').addEventListener('close', () => no(new Error('annullato')), { once: true });
    });
    const risposta = await inquadra('Inquadra il QR sul telefono del capo.');
    dialogo('<p class="muted">Mi collego…</p>');
    await o.accettaRisposta(risposta);
    await aperto(o.canale);
    if (!S.rete) return o.canale.close();
    S.rete.ospite?.chiudi();
    const ospite = new Ospite(o.canale, S.user.uid);
    S.rete.ospite = ospite;
    db = ospite;
    ospite.alChiusura = () => { if (S.rete?.ospite === ospite) render(); };
    const { roomId } = await ospite.benvenuto;
    chiudiDialogo();
    await entraInStanza(roomId);
    render();
  } catch (e) {
    if (e.message !== 'annullato') { chiudiDialogo(); toast(e.message); }
    if (!S.rete?.ospite) { S.rete = null; render(); }
  }
}

// ---------- modalità Traditori ----------
// Partita lunga a eliminazione (vedi js/traditori.js). Il capo stanza fa da arbitro come nella classica:
// chiude le fasi (allo scadere o quando hanno fatto tutti), conta i voti e scrive l'esito.
// Dati: rooms/{id}/tr (pubblico: fase, vivi, eventi), secret/{id}/{round} (ruoli, premi, storia),
// hands/{id}/{round}/{uid} (la tua carta e i tuoi premi), azioni/{id}/{chiave}/{uid} (voti, sospetti, prove),
// notte/{id}/{chiave}/{uid} (scelte dei Traditori, leggibili solo da loro), traditori/{id}/{round}/{uid} (per le regole).

const traditoriScelti = (r = S.room) => r?.modalita === 'traditori' && !S.rete && T.puoGiocare(Object.keys(r.players ?? {}).length);
const vivo = (uid) => !!S.room?.tr?.vivi?.[uid];
const viviUids = () => Object.keys(S.room?.tr?.vivi ?? {}).filter((u) => u in (S.room.inGioco ?? {}));
const fattoOra = (uid) => !!S.room?.tr?.chiave && S.room.tr.fatto?.[uid] === S.room.tr.chiave;
const eventiTr = (t = S.room?.tr) => Object.values(t?.eventi ?? {});
const pillTr = (ruolo, testo) => `<span class="pill ${T.squadra(ruolo)}">${T.EMOJI[ruolo]} ${esc(testo)}</span>`;
const SCELTE_FASE = ['tavola', 'ballottaggio', 'notte', 'prova', 'finale', 'finaleVoto'];

// Lo switch appare solo da 7 giocatori in su (e solo online).
function sceltaTraditori(n) {
  if (S.rete || !T.puoGiocare(n)) return '';
  const on = traditoriScelti();
  if (!sonoHost()) return on ? `<p class="muted">😈 Modalità Traditori: da ${T.MIN_TRADITORI} a ${T.MAX_TRADITORI} Traditori segreti, notti, prove e finale.</p>` : '';
  return `<section class="panel timer-scelta">
    <label><input type="checkbox" data-change="traditori" ${on ? 'checked' : ''}><span>😈 Modalità Traditori</span><output>${on ? 'attiva' : 'spenta'}</output></label>
    <p class="muted piccolo">Partita lunga: tavola rotonda, omicidi di notte, prove per scudi, pugnali e buste, finale a ${T.SOGLIA_FINALE}. Da ${T.MIN} a ${T.MAX} giocatori.</p></section>`;
}

// Nuova fase: tiene vivi, giorno ed eventi, azzera il resto. La chiave identifica la fase nelle regole.
function faseTr(base, fase, extra = {}, round = S.room.round) {
  const n = (base.n ?? 0) + 1;
  // la tavola rotonda parte col giro di parole: il timer si accende quando il capo avvia il giro
  const durata = fase === 'tavola' ? null : (T.DURATA[fase] ?? null);
  return {
    giorno: base.giorno, vivi: base.vivi, eventi: base.eventi ?? null, giocate: base.giocate ?? null,
    n, chiave: `${round}-${n}`, fase, fine: durata ? ora() + durata : null, durata, ...extra,
  };
}

async function avviaTraditori() {
  const uids = Object.keys(S.room.players);
  if (!T.puoGiocare(uids.length)) return toast(`Servono da ${T.MIN} a ${T.MAX} giocatori.`);
  const nomi = Object.fromEntries(uids.map((u) => [u, S.room.players[u].nome]));
  const ruoli = T.assegnaRuoli(uids);
  const monete = T.moneteIniziali(uids, S.room.monete);
  const fiducia = T.fiduciaDelGiorno(1);
  const mani = T.mani(ruoli, nomi);
  const round = (S.room.round ?? 0) + 1;
  const base = { giorno: 1, vivi: Object.fromEntries(uids.map((u) => [u, true])), n: 0 };
  // primo giorno: parola segreta col giro guidato dall'app, e il cielo è ammesso
  const tr = faseTr(base, 'tavola', { cielo: true, giro: { ordine: G.mescola(uids), tipo: fiducia.tipo } }, round);
  const modifiche = {
    [`secret/${S.roomId}/${round}`]: {
      ruoli, fiducia: { 1: fiducia }, premi: null, storia: null, monete,
    },
    [`${roomPath()}/status`]: 'playing',
    [`${roomPath()}/round`]: round,
    [`${roomPath()}/inGioco`]: nomi,
    [`${roomPath()}/iniziatoIl`]: serverTimestamp(),
    [`${roomPath()}/nGiocatori`]: uids.length,
    [`${roomPath()}/voted`]: null,
    [`${roomPath()}/result`]: null,
    [`${roomPath()}/fineVoto`]: null,
    [`${roomPath()}/durataVoto`]: null,
    [`${roomPath()}/tr`]: tr,
  };
  for (const u of uids) {
    modifiche[`hands/${S.roomId}/${round}/${u}`] = { ...mani[u], fiducia: T.manoFiducia(fiducia, ruoli[u], 1), monete: monete[u], compagni: Object.keys(ruoli).filter((x) => x !== u && ruoli[u] === T.TRADITORE && ruoli[x] === T.TRADITORE) };
    if (ruoli[u] === T.TRADITORE) modifiche[`traditori/${S.roomId}/${round}/${u}`] = true;
  }
  await update(ref(db), modifiche);
}

// A ogni aggiornamento della stanza: ricarico la mia carta quando cambia fase, e il capo programma la chiusura.
function trOsserva() {
  const t = S.room.tr;
  const io = S.user.uid;
  if (S.manoRound !== S.room.round) { S.manoRound = S.room.round; S.coperta = true; S.mano = null; }
  if (S.room.inGioco?.[io] && S.trChiave !== t.chiave) {
    Object.assign(S, { trChiave: t.chiave, trTratto: null, scelta: null, trMio: null, trCambia: false, trPugnale: false, trNotte: null });
    caricaManoTr();
  }
  if (!sonoHost() || !SCELTE_FASE.includes(t.fase)) return;
  if (t.fine && trOsserva.fine !== t.chiave) {
    trOsserva.fine = t.chiave;
    setTimeout(() => { if (S.room?.tr?.chiave === t.chiave && sonoHost()) trChiudi(t.chiave); }, Math.max(0, t.fine - ora()) + 1500);
  }
  const attesi = viviUids();
  if (attesi.length && attesi.every(fattoOra) && trOsserva.tutti !== t.chiave) {
    trOsserva.tutti = t.chiave;
    const grazia = { notte: 2000, prova: 1000 }[t.fase] ?? ULTIMI_SECONDI_MS; // ai voti restano pochi secondi per cambiare idea
    setTimeout(() => {
      if (S.room?.tr?.chiave === t.chiave && sonoHost() && viviUids().every(fattoOra)) trChiudi(t.chiave);
      else trOsserva.tutti = null;
    }, grazia);
  }
}

async function caricaManoTr() {
  const { round, tr: t } = S.room;
  const [mano, mia] = await Promise.all([
    get(ref(db, `hands/${S.roomId}/${round}/${S.user.uid}`)),
    get(ref(db, `azioni/${S.roomId}/${t.chiave}/${S.user.uid}`)).catch(() => null),
  ]);
  if (S.room?.tr?.chiave !== t.chiave) return;
  S.mano = mano.val();
  S.trMio = mia?.val() ?? null;
  ascoltaNotte();
  ascoltaDisegno();
  render();
}

// Di notte i Traditori vedono in diretta le scelte dei compagni.
function ascoltaNotte() {
  unsubNotte?.();
  unsubNotte = null;
  unsubDisegno?.();
  unsubDisegno = null;
  const t = S.room?.tr;
  if (t?.fase !== 'notte' || S.mano?.ruolo !== T.TRADITORE || !vivo(S.user.uid)) return;
  unsubNotte = onValue(ref(db, `notte/${S.roomId}/${t.chiave}`), (snap) => {
    S.trNotte = snap.val() ?? {};
    if (S.trNotte[S.user.uid] && !S.trMio) S.trMio = { b: S.trNotte[S.user.uid] };
    render();
  }, () => {});
}

async function inviaTr(dati) {
  const t = S.room.tr;
  const io = S.user.uid;
  const modifiche = {};
  if (t.fase === 'notte' && S.mano?.ruolo === T.TRADITORE) modifiche[`notte/${S.roomId}/${t.chiave}/${io}`] = dati.b;
  else modifiche[`azioni/${S.roomId}/${t.chiave}/${io}`] = dati;
  if (vivo(io)) modifiche[`${roomPath()}/tr/fatto/${io}`] = t.chiave;
  await update(ref(db), modifiche);
  if (S.room?.tr?.chiave !== t.chiave) return;
  S.trMio = dati;
  S.trCambia = false;
  if (t.fase === 'prova') S.provaFinita = t.chiave;
  render();
}

async function inviaScelta() {
  const b = S.scelta;
  if (!b) return;
  const t = S.room.tr;
  if (!vivo(S.user.uid)) return inviaTr({ scommessa: b });
  const dati = { b };
  if (S.trPugnale && S.mano?.premi?.pugnale && ['tavola', 'ballottaggio'].includes(t.fase) && b !== G.CIELO) dati.pugnale = true;
  await inviaTr(dati);
}

// Solo il capo: chiude la fase corrente e scrive l'esito in un'unica scrittura.
async function trChiudi(chiave) {
  if (trChiudi.chiave === chiave) return;
  const r = S.room;
  const t = r?.tr;
  if (!t || t.chiave !== chiave || !sonoHost() || r.status !== 'playing') return;
  trChiudi.chiave = chiave;
  try {
    const round = r.round;
    const [segretoSnap, azioniSnap, notteSnap] = await Promise.all([
      get(ref(db, `secret/${S.roomId}/${round}`)),
      get(ref(db, `azioni/${S.roomId}/${chiave}`)),
      t.fase === 'notte' ? get(ref(db, `notte/${S.roomId}/${chiave}`)) : null,
    ]);
    const segreto = segretoSnap.val();
    const { ruoli } = segreto;
    const premi = segreto.premi ?? {};
    const azioni = azioniSnap.val() ?? {};
    const vivi = viviUids();
    const sec = (p) => `secret/${S.roomId}/${round}/${p}`;
    const mano = (u, p) => `hands/${S.roomId}/${round}/${u}/${p}`;
    const modifiche = {};
    const eventi = eventiTr(t);
    const senza = (u) => { const v = { ...t.vivi }; delete v[u]; return v; };
    let nuovo;
    let vincitore = null;

    if (t.fase === 'tavola' || t.fase === 'ballottaggio') {
      const bersagli = t.fase === 'ballottaggio' ? Object.keys(t.candidati ?? {}) : vivi;
      const conta = T.contaVoti(azioni, { votanti: vivi, bersagli, cielo: !!t.cielo, premi });
      for (const u of conta.pugnali) { modifiche[sec(`premi/${u}/pugnale`)] = null; modifiche[mano(u, 'premi/pugnale')] = null; }
      const esito = T.esitoTavola(conta, { ballottaggio: t.fase === 'ballottaggio' });
      const scommesse = Object.fromEntries(Object.entries(azioni)
        .filter(([u, a]) => !vivi.includes(u) && u in (r.inGioco ?? {}) && a?.scommessa).map(([u, a]) => [u, a.scommessa]));
      const voti = conta.validi;
      if (esito.pari) {
        eventi.push({ tipo: 'pari', g: t.giorno, voti, pari: esito.pari });
        nuovo = faseTr({ ...t, eventi }, 'ballottaggio', { candidati: Object.fromEntries(esito.pari.map((u) => [u, true])), annuncio: { tipo: 'pari', voti, pari: esito.pari } });
      } else if (esito.nessuno) {
        eventi.push({ tipo: 'nessuno', g: t.giorno, voti });
        nuovo = faseTr({ ...t, eventi }, 'esito', { annuncio: { tipo: 'nessuno', voti } });
      } else {
        const u = esito.espulso;
        const ev = { tipo: 'espulso', g: t.giorno, uid: u, ruolo: ruoli[u], voti, ...(esito.sorteggio && { sorteggio: esito.sorteggio }) };
        eventi.push(ev);
        if (Object.keys(scommesse).length) modifiche[sec(`storia/scommesse/${chiave}`)] = { ...scommesse, espulso: u };
        nuovo = faseTr({ ...t, vivi: senza(u), eventi }, 'esito', { annuncio: ev });
        vincitore = T.vincitoreSubito(nuovo, ruoli);
      }
    } else if (t.fase === 'notte') {
      const sondaggio = {};
      for (const u of vivi) {
        const b = azioni[u]?.b;
        if (ruoli[u] !== T.TRADITORE && b && b !== u && vivi.includes(b)) sondaggio[u] = b;
      }
      if (Object.keys(sondaggio).length) modifiche[sec(`storia/sondaggi/${t.giorno}`)] = sondaggio;
      const sospetti = {};
      for (const b of Object.values(sondaggio)) sospetti[b] = (sospetti[b] ?? 0) + 1;
      const esito = T.esitoNotte(notteSnap?.val() ?? {}, { ruoli, tr: t, premi });
      let vivi2 = t.vivi;
      let ev;
      if (esito.salvo) {
        modifiche[sec(`premi/${esito.salvo}/scudo`)] = null;
        modifiche[mano(esito.salvo, 'premi/scudo')] = null;
        ev = { tipo: 'salvo', g: t.giorno };
      } else if (esito.ucciso) {
        vivi2 = senza(esito.ucciso);
        ev = { tipo: 'ucciso', g: t.giorno, uid: esito.ucciso };
      } else ev = { tipo: 'nessuno-notte', g: t.giorno };
      eventi.push(ev);
      nuovo = faseTr({ ...t, giorno: t.giorno + 1, vivi: vivi2, eventi }, 'mattina', { annuncio: { ...ev, sospetti } });
      vincitore = T.vincitoreSubito(nuovo, ruoli);
    } else if (t.fase === 'prova') {
      const monete = { ...(segreto.monete ?? {}) };
      const cambiate = new Set();
      let chi;
      if (t.prova.tipo === 'asta') {
        const asta = T.esitoAsta(azioni, { tr: t, monete });
        chi = asta.vincitore;
        if (chi) { monete[chi] -= asta.offerta; cambiate.add(chi); }
      } else {
        const classifica = T.classificaProva(azioni, { tr: t });
        [chi] = classifica;
        classifica.slice(1, T.MONETE_PIAZZA.length).forEach((u, i) => { monete[u] = (monete[u] ?? 0) + T.MONETE_PIAZZA[i + 1]; cambiate.add(u); });
      }
      if (chi) {
        const premio = T.premioCasuale(premi[chi]);
        modifiche[sec(`storia/premi/${chiave}`)] = { uid: chi, premio, g: t.giorno, tipo: t.prova.tipo };
        if (premio === 'busta') modifiche[mano(chi, `premi/buste/g${t.giorno}`)] = { g: t.giorno, nomi: T.busta(chi, { ruoli, tr: t }).map((u) => r.inGioco[u]) };
        else { modifiche[sec(`premi/${chi}/${premio}`)] = true; modifiche[mano(chi, `premi/${premio}`)] = true; }
      }
      for (const u of cambiate) { modifiche[sec(`monete/${u}`)] = monete[u]; modifiche[mano(u, 'monete')] = monete[u]; }
      modifiche[sec('storia/prove')] = (segreto.storia?.prove ?? 0) + 1;
      // nuova prova di fiducia (parola, domanda sfasata o disegno, a turno) e nuovo giro, in ordine casuale
      const fiducia = T.fiduciaDelGiorno(t.giorno, Object.values(segreto.fiducia ?? {}).map((f) => f.chiave));
      modifiche[sec(`fiducia/${t.giorno}`)] = fiducia;
      for (const [u, ruolo] of Object.entries(ruoli)) modifiche[mano(u, 'fiducia')] = T.manoFiducia(fiducia, ruolo, t.giorno);
      nuovo = faseTr(t, 'tavola', { giro: { ordine: G.mescola(vivi), tipo: fiducia.tipo }, annuncio: { tipo: 'prova', vinto: !!chi, asta: t.prova.tipo === 'asta' } });
    } else if (t.fase === 'finale') {
      // primo tempo: tutti al cielo → fine; anche uno solo che vuole continuare → si vota per tutti
      const esito = T.esitoSceltaFinale(azioni, { votanti: vivi });
      if (esito.fine) {
        eventi.push({ tipo: 'cielo', g: t.giorno });
        nuovo = { ...t, eventi };
        vincitore = T.vincitoreFinale(t, ruoli);
      } else {
        eventi.push({ tipo: 'continua', g: t.giorno, chi: esito.continua });
        nuovo = faseTr({ ...t, eventi }, 'finaleVoto', { finale: true, annuncio: { tipo: 'continua', chi: esito.continua } });
      }
    } else if (t.fase === 'finaleVoto') {
      const esito = T.esitoVotoFinale(azioni, { votanti: vivi });
      const voti = Object.fromEntries(vivi.filter((u) => azioni[u]?.b && azioni[u].b !== u && vivi.includes(azioni[u].b)).map((u) => [u, { b: azioni[u].b }]));
      if (esito.nessuno) {
        nuovo = faseTr({ ...t, eventi }, 'esito', { finale: true, annuncio: { tipo: 'nessuno-finale' } });
      } else {
        const ev = { tipo: 'finale', g: t.giorno, uid: esito.espulso, voti, ...(esito.sorteggio && { sorteggio: esito.sorteggio }) };
        eventi.push(ev);
        nuovo = faseTr({ ...t, vivi: senza(esito.espulso), eventi }, 'esito', { finale: true, annuncio: ev });
        if (Object.keys(nuovo.vivi).length <= 2) vincitore = T.vincitoreFinale(nuovo, ruoli);
      }
    }
    if (vincitore) return await fineTraditori(vincitore, nuovo, segreto, modifiche);
    modifiche[`${roomPath()}/tr`] = nuovo;
    await update(ref(db), modifiche);
  } catch (e) {
    console.error(e); toast(e.message);
    trChiudi.chiave = null;
  }
}

// Solo il capo: dopo l'annuncio del mattino o dell'espulsione, si passa alla fase successiva.
async function trAvanti() {
  const t = S.room.tr;
  if (!sonoHost() || !['mattina', 'esito'].includes(t.fase)) return;
  let nuovo;
  if (t.finale || viviUids().length <= T.SOGLIA_FINALE) nuovo = faseTr(t, 'finale');
  else if (t.fase === 'esito') nuovo = faseTr(t, 'notte');
  else {
    const fatti = fattiPartita();
    const tipi = Object.keys(PR.TIPI).filter((x) => x !== 'ricordi' || fatti.length >= 4);
    const { tipo, giocate } = T.prossimaProva(tipi, Object.values(t.giocate ?? {}));
    nuovo = faseTr({ ...t, giocate }, 'prova', {
      prova: { tipo, seme: Math.floor(G.casuale() * 2 ** 32) },
    });
  }
  await update(roomRef(), { tr: nuovo });
}

async function fineTraditori(vincitore, t, segreto, modifiche) {
  const r = S.room;
  const presenti = (u) => u in (r.inGioco ?? {});
  const ruoli = Object.fromEntries(Object.entries(segreto.ruoli).filter(([u]) => presenti(u)));
  const eventi = eventiTr(t);
  const storia = {
    voti: Object.fromEntries(eventi.map((e, i) => [i, e.voti ? Object.fromEntries(Object.entries(e.voti).map(([u, v]) => [u, v.b])) : null]).filter(([, v]) => v)),
    sondaggi: segreto.storia?.sondaggi,
    scommesse: segreto.storia?.scommesse,
    prove: segreto.storia?.prove ?? 0,
    monete: segreto.monete,
  };
  const punti = T.punteggi(ruoli, t, storia, vincitore);
  const vincitori = Object.keys(ruoli).filter((u) => T.squadra(ruoli[u]) === vincitore);
  G.bonusSerie(punti, r.classifica, vincitori);
  const ospiti = Object.fromEntries(Object.keys(ruoli).filter((u) => r.players?.[u]?.ospite).map((u) => [u, true]));
  const partita = {
    modalita: 'traditori', vincitore, vincitori, ruoli, punti, ospiti, giocatori: r.inGioco,
    eventi, vivi: t.vivi ?? {}, fiducia: segreto.fiducia ?? null, premiVinti: Object.values(segreto.storia?.premi ?? {}).map(({ premio, g, tipo }) => ({ premio, g, tipo })), // chi ha vinto resta segreto
    nTraditori: Object.values(ruoli).filter((x) => x === T.TRADITORE).length, finitaIl: Date.now(),
  };
  Object.assign(modifiche, {
    [`${roomPath()}/status`]: 'ended',
    [`${roomPath()}/result`]: partita,
    [`${roomPath()}/classifica`]: G.aggiungiAllaClassifica(r.classifica, partita),
    [`${roomPath()}/tr`]: null,
    // le monete passano intere alla prossima partita in questa stanza
    ...Object.fromEntries(Object.entries(segreto.monete ?? {}).filter(([u]) => presenti(u)).map(([u, m]) => [`${roomPath()}/monete/${u}`, m])),
    [`games/${S.roomId}_${r.round}`]: { roomId: S.roomId, round: r.round, hostUid: S.user.uid, ...partita, finitaIl: serverTimestamp() },
  });
  await update(ref(db), modifiche);
}

// Fatti pubblici della partita per la prova "Chi si ricorda?".
function fattiPartita() {
  const fatti = [];
  const nome = (u) => S.room.inGioco?.[u] ?? '???';
  for (const e of eventiTr()) {
    if (e.tipo === 'ucciso') fatti.push({ domanda: `Chi è stato ucciso la notte ${e.g}?`, giusta: e.uid });
    if (e.tipo === 'espulso') fatti.push({ domanda: `Chi è stato espulso il giorno ${e.g}?`, giusta: e.uid });
    for (const [u, v] of Object.entries(e.voti ?? {})) {
      if (v?.b && v.b !== G.CIELO) fatti.push({ domanda: `Il giorno ${e.g}, ${nome(u)} ha votato…`, giusta: v.b });
    }
  }
  return fatti;
}

const provaInCorso = () => S.room?.status === 'playing' && S.room.tr?.fase === 'prova'
  && S.provaChiave === S.room.tr.chiave && S.provaEl?.isConnected && S.provaFinita !== S.room.tr.chiave && S.provaIniziata;

function montaProva() {
  const $posto = document.getElementById('prova-gioco');
  const t = S.room.tr;
  if (!$posto) return;
  if (S.provaChiave !== t.chiave) {
    S.provaChiave = t.chiave;
    S.provaIniziata = false;
    S.provaEl = PR.creaGioco({ tipo: t.prova.tipo, seme: t.prova.seme, fatti: fattiPartita(), nomi: S.room.inGioco, monete: S.mano?.monete ?? 0 },
      (ris) => tenta(() => inviaTr({ ...ris, ...(t.prova.tipo === 'asta' && { at: serverTimestamp() }) })));
    S.provaEl.addEventListener('click', () => { S.provaIniziata = true; }, { once: true });
  }
  $posto.append(S.provaEl);
}

function statoTr() {
  const t = S.room.tr;
  const attesi = viviUids();
  const fatti = attesi.filter(fattoOra).length;
  const verbo = { notte: 'hanno scelto', prova: 'hanno finito' }[t.fase] ?? 'hanno votato';
  return fatti === attesi.length && t.fase !== 'prova' ? '<span class="ok">Hanno fatto tutti: pochi secondi e si chiude…</span>' : `${fatti}/${attesi.length} ${verbo}`;
}
function aggiornaStatoTr() {
  const $s = document.getElementById('tr-stato');
  if ($s) $s.innerHTML = statoTr();
}

// Come è uscito di scena un giocatore (per la lista dei vivi e il risultato).
function uscita(u, eventi) {
  const e = eventi.find((x) => x.uid === u && ['ucciso', 'espulso', 'finale'].includes(x.tipo));
  if (!e) return null;
  if (e.tipo === 'ucciso') return `☠️ ucciso la notte ${e.g}`;
  if (e.tipo === 'espulso') return `🚪 espulso il giorno ${e.g} · ${T.EMOJI[e.ruolo]} ${e.ruolo}`;
  return '🚪 espulso nel finale';
}

const listaVoti = (voti, cielo = 'Nessuno') => {
  const righe = Object.entries(voti ?? {}).map(([u, v]) => `<li><span>${esc(nomeDi(u))}</span><span>➜ ${v.b === G.CIELO ? `${G.EMOJI_CIELO} ${cielo}` : esc(nomeDi(v.b))}${v.x2 ? ' 🗡️×2' : ''}</span></li>`);
  return righe.length ? `<ul class="list voti-tr">${righe.join('')}</ul>` : '<p class="muted">Nessun voto.</p>';
};

function annuncioTr(a) {
  if (!a) return '';
  const chi = (u) => `<strong>${esc(nomeDi(u))}</strong>`;
  const sospetti = Object.entries(a.sospetti ?? {}).sort((x, y) => y[1] - x[1]);
  const sondaggio = sospetti.length
    ? `<p class="muted">🕵️ Sospetti dei Fedeli stanotte: ${sospetti.map(([u, k]) => `${esc(nomeDi(u))} ${k}`).join(' · ')}</p>` : '';
  const testi = {
    ucciso: () => `<div class="annuncio ko">☠️ Stanotte i Traditori hanno ucciso ${chi(a.uid)}.</div>${sondaggio}`,
    salvo: () => `<div class="annuncio ok">🛡️ Stanotte non è morto nessuno.</div>${sondaggio}`,
    'nessuno-notte': () => `<div class="annuncio">🌙 Stanotte non è successo niente.</div>${sondaggio}`,
    espulso: () => `<div class="annuncio">🚪 ${chi(a.uid)} è stato espulso: era ${pillTr(a.ruolo, a.ruolo)}</div>
      ${a.sorteggio ? '<p class="muted">Parità anche al ballottaggio: deciso a sorte.</p>' : ''}${listaVoti(a.voti)}`,
    finale: () => `<div class="annuncio">🚪 ${chi(a.uid)} è stato espulso. Il ruolo resta segreto fino alla fine.</div>
      ${a.sorteggio ? '<p class="muted">Parità: deciso a sorte.</p>' : ''}${listaVoti(a.voti, 'Finiamo qui')}`,
    nessuno: () => `<div class="annuncio">${G.EMOJI_CIELO} Oggi nessuno viene espulso.</div>${listaVoti(a.voti)}`,
    pari: () => `<div class="annuncio">⚖️ Parità tra ${a.pari.map(chi).join(' e ')}: si rivota solo tra loro.</div>${listaVoti(a.voti)}`,
    prova: () => `<p class="muted">🎯 ${a.asta ? 'Asta chiusa' : 'Prova finita'}: ${a.vinto ? 'qualcuno ha vinto un premio a sorpresa' : 'nessuno ha vinto il premio'}${a.asta ? '' : ', e qualcuno ha guadagnato monete'}.</p>`,
    continua: () => `<div class="annuncio ko">⚠️ Non tutti vogliono finire: ${a.chi.map(chi).join(', ')} ${a.chi.length > 1 ? 'hanno' : 'ha'} scelto di continuare. Si vota chi espellere.</div>`,
    'nessuno-finale': () => `<div class="annuncio">Nessuno ha votato: si torna alla scelta.</div>`,
  };
  return testi[a.tipo]?.() ?? '';
}

function cartaTr() {
  const m = S.mano;
  const t = S.room.tr;
  if (!m) return '<div class="carta coperta mini">Distribuzione carte…</div>';
  const f = m.fiducia;
  const oggi = f?.g === t.giorno && !t.finale;
  if (S.coperta) {
    return `<div class="carta coperta mini" data-action="gira"><span class="carta-dorso">🂠</span>
      <span>${cartaVista() ? 'La tua carta' : '<strong>Tocca per vedere il tuo ruolo</strong>'}${oggi && t.fase === 'tavola' ? ` <span class="tag">${T.FIDUCIA[f.tipo].emoji} c'è ${f.tipo === 'domanda' ? 'la domanda' : f.tipo === 'disegno' ? 'cosa disegnare' : 'la parola'} di oggi</span>` : ''}</span></div>`;
  }
  const premi = m.premi ?? {};
  const buste = Object.values(premi.buste ?? {});
  const oggetti = [
    premi.scudo ? `${T.PREMI.scudo.emoji} Scudo: ${T.PREMI.scudo.spiega}` : '',
    premi.pugnale ? `${T.PREMI.pugnale.emoji} Pugnale: ${T.PREMI.pugnale.spiega}` : '',
    ...buste.map((b) => `${T.PREMI.busta.emoji} Busta del giorno ${b.g}: ${Object.values(b.nomi ?? {}).map(esc).join(', ')}. Almeno uno è un Traditore.`),
  ].filter(Boolean);
  const parola = oggi ? `<div class="muted piccolo">${T.FIDUCIA[f.tipo].emoji} ${T.FIDUCIA[f.tipo].nome}${f.tipo === 'disegno' ? ': si disegna' : ''}</div>
    <div class="evidenza">${esc(f.testo)}</div><div class="muted">${esc(f.nota)}</div>` : '';
  return `<div class="carta scoperta ${m.squadra}" data-action="gira">
      <div class="ruolo"><span class="pill ${m.squadra} grande">${T.EMOJI[m.ruolo]} ${m.ruolo}</span></div>
      ${parola}<div>${esc(m.info)}</div>
      <div class="muted">🪙 ${m.monete ?? 0} monete</div>
      ${oggetti.length ? `<ul class="premi">${oggetti.map((o) => `<li>${o}</li>`).join('')}</ul>` : ''}
      <p class="muted piccolo" style="margin-top:10px">Tocca per coprire</p></div>`;
}

// Voti, sospetti, vittime e scommesse: un bottone in fondo apre la scelta dal basso.
// Con "diretta" le opzioni sono bottoni già sullo schermo (es. Finiamo qui / Continuiamo).
const testoSceltaTr = (b) => (b === G.CIELO ? `${G.EMOJI_CIELO} ${S.room.tr.fase === 'finale' ? 'Finiamo qui' : 'Nessuno oggi'}` : b === T.CONTINUA ? '🗳️ Continuiamo a votare' : nomeDi(b));
function sceltaTr(cfg) {
  S.sceltaTr = { ...cfg, chiave: S.room.tr.chiave };
  if (S.trMio && !S.trCambia) {
    const b = S.trMio.b ?? S.trMio.scommessa;
    return `<div class="votato"><span>✅ Hai scelto <strong>${esc(testoSceltaTr(b))}</strong>${S.trMio.pugnale ? ' 🗡️×2' : ''}</span><button class="link" data-action="tr-cambia">Cambia</button></div>`;
  }
  if (cfg.diretta) {
    return `<div class="riga-bottoni">${cfg.opzioni.map(([u, testo]) => `<button class="${u === G.CIELO ? 'primary' : ''} grande" data-action="tr-diretta" data-uid="${esc(u)}">${esc(testo)}</button>`).join('')}</div>`;
  }
  return `<button class="primary full grande" data-action="tr-apri">${cfg.apri}</button>`;
}

function foglioTr(f) {
  const cfg = S.sceltaTr;
  if (!cfg || cfg.chiave !== f.chiave || S.room?.tr?.chiave !== f.chiave || (S.trMio && !S.trCambia)) return null;
  const speciali = [G.CIELO, T.CONTINUA];
  const b = ([u, testo]) => `<button data-action="tr-scegli" data-uid="${esc(u)}" class="${S.scelta === u ? 'scelto' : ''}">${esc(testo)}</button>`;
  const normali = cfg.opzioni.filter(([u]) => !speciali.includes(u));
  const altre = cfg.opzioni.filter(([u]) => speciali.includes(u));
  return `<h2>${esc(cfg.domanda)}</h2>
    ${cfg.spiega ? `<p class="muted piccolo">${cfg.spiega}</p>` : ''}
    <div class="voti">${normali.map(b).join('')}</div>
    ${altre.length ? `<div class="voti-cielo">${altre.map(b).join('')}</div>` : ''}
    ${cfg.nota ?? ''}
    <button class="primary full grande" data-action="tr-invia" ${S.scelta ? '' : 'disabled'}>${S.scelta ? `${cfg.bottone}: ${esc(testoSceltaTr(S.scelta))}` : 'Tocca un nome'}</button>`;
}

function vistaTraditori() {
  const r = S.room;
  const t = r.tr;
  const io = S.user.uid;
  S.sceltaTr = null;
  if (!r.inGioco?.[io]) return vistaFuoriPartita('Partita dei Traditori in corso: aspetta la fine.');
  const vivi = viviUids();
  const fantasma = !vivo(io);
  const altri = (lista) => lista.filter((u) => u !== io).map((u) => [u, nomeDi(u)]);
  const titoli = {
    tavola: `☀️ Giorno ${t.giorno}: tavola rotonda`, ballottaggio: `⚖️ Giorno ${t.giorno}: ballottaggio`, notte: `🌙 Notte ${t.giorno}`,
    mattina: `🌅 Giorno ${t.giorno}`, prova: `🎯 Giorno ${t.giorno}: la prova`, esito: t.finale ? '🏁 Finale' : `☀️ Giorno ${t.giorno}`, finale: '🏁 Finale', finaleVoto: '🏁 Finale: si vota',
  };
  const prossima = () => (t.finale || vivi.length <= T.SOGLIA_FINALE ? '🏁 Al finale' : t.fase === 'esito' ? '🌙 Cala la notte' : '🎯 Alla prova');
  const avanti = () => (sonoHost() ? `<button class="primary full grande" data-action="tr-avanti">${prossima()}</button>`
    : '<div class="attesa"><span class="puntini"></span> Quando siete pronti il capo stanza va avanti</div>');
  const fantasmaAspetta = '<p class="muted piccolo stato">👻 Sei un fantasma: guarda come va a finire.</p>';
  let corpo = '';
  let sotto = '';
  let azioni = '';

  if (t.fase === 'tavola' || t.fase === 'ballottaggio') {
    const candidati = t.fase === 'ballottaggio' ? Object.keys(t.candidati ?? {}).filter((u) => vivo(u)) : vivi;
    const giro = t.fase === 'tavola' && t.giro ? T.statoGiro(t.giro, ora()) : null;
    const nota = t.cielo ? `<p class="muted piccolo">Oggi si può scegliere anche ${G.EMOJI_CIELO} Nessuno: se è il più votato non esce nessuno.</p>` : '';
    if (giro && !giro.finito) {
      const tipo = tipoGiro(t.giro);
      sotto = giro.partito ? 'Quando tocca a te hai <strong>10 secondi</strong>. Gli altri ascoltano.'
        : `${tipo.emoji} Prova di fiducia: <strong>${tipo.nome}</strong>. Guarda la tua carta, poi ${sonoHost() ? 'premi <strong>Inizia il giro</strong>' : 'il capo stanza avvia il giro'}.`;
      corpo = `${annuncioTr(t.annuncio)}${vistaGiro(giro)}`;
      if (!giro.partito) azioni = sonoHost() ? '<button class="primary full grande" data-action="tr-giro">🎙️ Inizia il giro</button><p class="muted piccolo stato">Alza il volume: il tuo telefono chiama i nomi.</p>'
        : '<div class="attesa"><span class="puntini"></span> Il capo stanza avvia il giro</div>';
      return paginaTr(corpo, { vivi, fantasma, titolo: titoli[t.fase], sotto, azioni });
    }
    const pugnale = S.mano?.premi?.pugnale && !fantasma
      ? `<label class="check"><input type="checkbox" data-change="tr-pugnale" ${S.trPugnale ? 'checked' : ''}> 🗡️ Usa il pugnale: il mio voto vale doppio (e tutti lo vedranno)</label>` : '';
    sotto = t.fase === 'ballottaggio' ? 'Parità: si rivota solo tra i più votati.'
      : fantasma ? `Sei un fantasma: scommetti su chi verrà espulso (+${T.PUNTI.scommessa} se indovini).` : 'Discutete a voce, poi vota chi espellere. Chi esce rivela il ruolo.';
    corpo = `${t.giro && t.fase === 'tavola' ? dopoGiro(t.giro) : annuncioTr(t.annuncio)}${nota}`;
    azioni = fantasma
      ? sceltaTr({ domanda: 'Chi verrà espulso?', apri: '🎲 Scommetti', opzioni: candidati.map((u) => [u, nomeDi(u)]), bottone: 'Scommetti' })
      : sceltaTr({
        domanda: t.fase === 'ballottaggio' ? 'Ballottaggio: chi espelli?' : 'Chi espelli?',
        apri: '🗳️ Vota chi espellere',
        opzioni: [...altri(candidati), ...(t.cielo ? [[G.CIELO, `${G.EMOJI_CIELO} Nessuno oggi`]] : [])],
        bottone: 'Vota',
        nota: pugnale,
      });
  } else if (t.fase === 'notte') {
    if (fantasma) {
      sotto = 'È notte. Tu sei un fantasma: aspetta il mattino.';
      corpo = '<div class="vuoto"><span class="vuoto-emoji">🌙</span>I Traditori scelgono la vittima, i Fedeli dicono chi sospettano.</div>';
    } else if (S.mano?.ruolo === T.TRADITORE) {
      const compagni = Object.values(S.mano.compagni ?? {});
      const vittime = vivi.filter((u) => u !== io && !compagni.includes(u));
      const scelte = Object.entries(S.trNotte ?? {}).filter(([u]) => u !== io && vivo(u));
      sotto = '😈 Scegli con gli altri Traditori chi uccidere. Vince la più scelta, con la parità decide la sorte.';
      corpo = scelte.length ? `<section class="panel"><p class="muted piccolo">Le scelte dei tuoi compagni</p><ul class="list">${scelte.map(([u, b]) => `<li><span>${esc(nomeDi(u))}</span><span>➜ ${esc(nomeDi(b))}</span></li>`).join('')}</ul></section>`
        : '<div class="vuoto"><span class="vuoto-emoji">🔪</span>I tuoi compagni non hanno ancora scelto.</div>';
      azioni = sceltaTr({ domanda: 'Chi uccidete?', apri: '🔪 Scegli la vittima', opzioni: vittime.map((u) => [u, nomeDi(u)]), bottone: 'Conferma' });
    } else {
      sotto = `Chi pensi che sia un Traditore? È segreto: domattina si vede solo il conteggio (+${T.PUNTI.sospettoGiusto} se indovini).`;
      corpo = '<div class="vuoto"><span class="vuoto-emoji">🌙</span>Tutti toccano il telefono, così nessuno si tradisce.</div>';
      azioni = sceltaTr({ domanda: 'Chi sospetti?', apri: '🕵️ Di\' chi sospetti', opzioni: altri(vivi), bottone: 'Conferma' });
    }
  } else if (t.fase === 'mattina' || t.fase === 'esito') {
    sotto = t.fase === 'mattina' ? 'Ecco cos\'è successo stanotte. Commentate, poi si va alla prova.' : 'Ecco com\'è andato il voto.';
    corpo = annuncioTr(t.annuncio);
    azioni = avanti();
  } else if (t.fase === 'prova') {
    sotto = fantasma ? 'I vivi giocano un minigioco sul telefono.' : 'Gioca il minigioco: chi vince riceve in segreto un premio a sorpresa.';
    corpo = `<p class="muted piccolo centro">In palio: ${Object.values(T.PREMI).map((p) => p.emoji).join(' ')} · ${t.prova.tipo === 'asta' ? 'all\'asta si puntano le monete' : `2°, 3° e 4° guadagnano ${T.MONETE_PIAZZA.slice(1).join(', ')} 🪙`}</p>
      ${fantasma ? '<div class="vuoto"><span class="vuoto-emoji">👻</span>I vivi stanno giocando.</div>'
    : fattoOra(io) && S.provaChiave !== t.chiave ? '<div class="vuoto"><span class="vuoto-emoji">✅</span>Hai già giocato: aspetta gli altri.</div>' : '<div id="prova-gioco"></div>'}`;
  } else if (t.fase === 'finale') {
    sotto = `Siete rimasti in ${vivi.length}. Finite qui? Serve che lo scegliate <strong>tutti</strong>: se resta un Traditore vincono loro.`;
    corpo = annuncioTr(t.annuncio) || `<div class="vuoto"><span class="vuoto-emoji">🏁</span>Se anche uno solo vuole continuare, si vota chi espellere (senza rivelarne il ruolo) e poi si sceglie di nuovo.</div>`;
    azioni = fantasma ? fantasmaAspetta
      : `${sceltaTr({ diretta: true, domanda: 'Cosa fai?', opzioni: [[G.CIELO, `${G.EMOJI_CIELO} Finiamo qui`], [T.CONTINUA, '🗳️ Continuiamo']], bottone: 'Conferma' })}
        <p class="muted piccolo stato">Allo scadere chi non ha scelto vale come ${G.EMOJI_CIELO}.</p>`;
  } else if (t.fase === 'finaleVoto') {
    sotto = 'Vota chi espellere: esce il più votato e il ruolo resta segreto.';
    corpo = annuncioTr(t.annuncio);
    azioni = fantasma ? fantasmaAspetta : sceltaTr({ domanda: 'Chi espelli?', apri: '🗳️ Vota chi espellere', opzioni: altri(vivi), bottone: 'Vota' });
  }
  return paginaTr(corpo, { vivi, fantasma, titolo: titoli[t.fase], sotto, azioni });
}

// Il giro: l'app chiama ognuno (a voce dal telefono del capo) e dà 10 secondi a testa.
const tipoGiro = (giro) => T.FIDUCIA[giro?.tipo] ?? T.FIDUCIA.parola;
const SPIEGA_GIRO = {
  parola: 'Guarda la parola sulla tua carta: quando tocca a te di\' ad alta voce una parola collegata. I Traditori sanno solo la categoria.',
  domanda: 'Leggi la domanda sulla tua carta: quando tocca a te rispondi ad alta voce con un numero. I Traditori hanno una domanda diversa! Alla fine si scopre quella vera.',
  disegno: 'Guarda sulla carta cosa si disegna: quando tocca a te aggiungi <strong>un tratto</strong> sul tuo telefono, e tutti lo vedono. I Traditori non sanno cosa si disegna.',
};

function vistaGiro(g) {
  const t = S.room.tr;
  const tipo = tipoGiro(t.giro);
  const nomi = g.ordine.filter((u) => vivo(u) || g.partito).map((u) => esc(nomeDi(u)));
  if (!g.partito) {
    return `<section class="panel"><p>${SPIEGA_GIRO[t.giro.tipo ?? 'parola']}</p>
      <p class="muted piccolo">Ordine del giro, 10 secondi a testa:</p><p class="ordine">${nomi.join(' → ')}</p></section>`;
  }
  if (g.attesa) return `<div class="giro"><div class="giro-chi">Pronti…</div></div>${tavolaDisegno(t)}`;
  const io = g.chi === S.user.uid;
  const disegno = t.giro.tipo === 'disegno';
  const azione = io && disegno ? (S.trTrattoFatto === t.chiave ? '<div class="muted">Fatto! Ecco il tuo tratto.</div>' : '<div><strong>Disegna un tratto qui sotto!</strong></div>') : '';
  return `<div class="giro ${io ? 'tocca-a-te' : ''}" id="giro" data-idx="${g.idx}">
      <div class="muted">Tocca a</div>
      <div class="giro-chi">${io ? 'TE!' : esc(nomeDi(g.chi))}</div>
      <div class="giro-sec" id="giro-sec">${g.secondi}</div>${azione}
      <div class="muted piccolo">${g.prossimo ? `Poi: ${esc(nomeDi(g.prossimo))}` : 'Ultimo: poi si discute'} · ${g.idx + 1} di ${g.ordine.length}</div>
    </div>${tavolaDisegno(t)}`;
}

function dopoGiro(giro) {
  const t = S.room.tr;
  const tipo = tipoGiro(giro);
  const svela = giro.svela ? `<div class="annuncio">${giro.tipo === 'domanda' ? `❓ La domanda vera era: <strong>${esc(giro.svela)}</strong>` : `✏️ Si disegnava: <strong>${esc(giro.svela)}</strong>`}</div>` : '';
  return `<p class="muted piccolo">${tipo.emoji} Giro finito: ora discutete e votate.${giro.tipo === 'domanda' ? ' Chi ha detto un numero strano?' : giro.tipo === 'disegno' ? ' Chi ha fatto un tratto che non c\'entra?' : ''}</p>${svela}${tavolaDisegno(t)}`;
}

// ---------- disegno a pezzi ----------
const COLORI_TRATTO = ['#ff6b6b', '#4dabf7', '#51cf66', '#fcc419', '#cc5de8', '#ff922b', '#22b8cf', '#f06595', '#94d82d', '#845ef7', '#ffa8a8', '#74c0fc', '#ffffff', '#e599f7', '#a9e34b', '#ffd43b'];
const coloreDi = (u) => COLORI_TRATTO[Math.max(0, (S.room.tr?.giro?.ordine ?? []).indexOf(u)) % COLORI_TRATTO.length];

function tavolaDisegno(t) {
  if (t.giro?.tipo !== 'disegno' || !t.giro.inizio) return '';
  const autori = (t.giro.ordine ?? []).filter((u) => S.disegno?.[u]);
  return `<canvas id="disegno" class="disegno" width="600" height="600"></canvas>
    ${autori.length ? `<p class="legenda">${autori.map((u) => `<span><i style="background:${coloreDi(u)}"></i>${esc(nomeDi(u))}</span>`).join('')}</p>` : ''}`;
}

function ascoltaDisegno() {
  const t = S.room?.tr;
  const chiave = t?.fase === 'tavola' && t.giro?.tipo === 'disegno' ? t.chiave : null;
  if (S.disegnoChiave === chiave) return;
  unsubDisegno?.();
  unsubDisegno = null;
  Object.assign(S, { disegnoChiave: chiave, disegno: {} });
  if (!chiave) return;
  unsubDisegno = onValue(ref(db, `disegni/${S.roomId}/${chiave}`), (snap) => {
    const prima = Object.keys(S.disegno ?? {}).length;
    S.disegno = snap.val() ?? {};
    if (Object.keys(S.disegno).length !== prima) render(); else disegnaTavola();
  });
}

function disegnaTavola() {
  const $c = document.getElementById('disegno');
  if (!$c) return;
  const c = $c.getContext('2d');
  c.fillStyle = '#fdfaf3';
  c.fillRect(0, 0, $c.width, $c.height);
  const k = $c.width / 1000;
  const traccia = (punti, colore) => {
    if (!punti.length) return;
    c.strokeStyle = colore;
    c.fillStyle = colore;
    c.lineWidth = 7;
    c.lineCap = 'round';
    c.lineJoin = 'round';
    if (punti.length === 1) { c.beginPath(); c.arc(punti[0][0] * k, punti[0][1] * k, 5, 0, 7); c.fill(); return; }
    c.beginPath();
    punti.forEach(([x, y], i) => (i ? c.lineTo(x * k, y * k) : c.moveTo(x * k, y * k)));
    c.stroke();
  };
  const io = S.user.uid;
  for (const [u, s] of Object.entries(S.disegno ?? {})) if (u !== io || !S.trTratto) traccia(T.decodificaTratto(s), coloreDi(u) === '#ffffff' ? '#333' : coloreDi(u));
  if (S.trTratto) traccia(S.trTratto, coloreDi(io) === '#ffffff' ? '#333' : coloreDi(io));
}

// Chi è di turno disegna un solo tratto: si salva mentre lo fa (gli altri lo vedono crescere) e alla fine.
function montaDisegno() {
  const $c = document.getElementById('disegno');
  if (!$c) return;
  disegnaTavola();
  const t = S.room.tr;
  const g = T.statoGiro(t.giro, ora());
  if (g.chi !== S.user.uid || g.finito || S.trTrattoFatto === t.chiave) return;
  $c.classList.add('attiva');
  const chiave = t.chiave;
  const percorso = `disegni/${S.roomId}/${chiave}/${S.user.uid}`;
  let ultimo = 0;
  const salva = (forza) => {
    if (!S.trTratto || (!forza && Date.now() - ultimo < 350)) return;
    ultimo = Date.now();
    set(ref(db, percorso), T.codificaTratto(S.trTratto)).catch(() => {});
  };
  const punto = (e) => {
    const b = $c.getBoundingClientRect();
    return [((e.clientX - b.left) / b.width) * 1000, ((e.clientY - b.top) / b.height) * 1000];
  };
  const ancora = () => S.room?.tr?.chiave === chiave && T.statoGiro(S.room.tr.giro, ora()).chi === S.user.uid && S.trTrattoFatto !== chiave;
  $c.onpointerdown = (e) => {
    if (!ancora() || S.trTratto) return;
    e.preventDefault();
    $c.setPointerCapture?.(e.pointerId);
    S.trTratto = [punto(e)];
    disegnaTavola();
  };
  $c.onpointermove = (e) => {
    if (!S.trTratto || !ancora()) return;
    e.preventDefault();
    S.trTratto.push(punto(e));
    disegnaTavola();
    salva(false);
  };
  const fine = () => {
    if (!S.trTratto) return;
    salva(true);
    S.disegno = { ...S.disegno, [S.user.uid]: T.codificaTratto(S.trTratto) };
    S.trTratto = null;
    S.trTrattoFatto = chiave;
    render();
  };
  $c.onpointerup = fine;
  $c.onpointercancel = fine;
}

// A fine giro il capo rivela la domanda vera o il soggetto del disegno.
async function svelaGiro(st) {
  st.svela = true;
  const t = S.room.tr;
  const f = (await get(ref(db, `secret/${S.roomId}/${S.room.round}/fiducia/${t.giorno}`))).val();
  const testo = f?.tipo === 'domanda' ? f.vera : f?.soggetto;
  if (testo && S.room.tr?.chiave === t.chiave) await update(roomRef(), { 'tr/giro/svela': testo });
}

async function avviaGiro() {
  const t = S.room.tr;
  if (!sonoHost() || t.fase !== 'tavola' || !t.giro || t.giro.inizio) return;
  parla('Si comincia'); // sblocca la voce su iPhone: deve partire da un tocco
  const inizio = ora() + 2000;
  const discussione = minutiTimer(S.room) ? minutiTimer(S.room) * 60_000 : 0;
  const giro = T.durataGiro(t.giro);
  await update(roomRef(), {
    'tr/giro/inizio': inizio,
    'tr/fine': discussione ? inizio + giro + discussione : null,
    'tr/durata': discussione || null,
  });
}

function parla(testo) {
  try {
    const u = new SpeechSynthesisUtterance(testo);
    u.lang = 'it-IT';
    u.rate = 1.05;
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  } catch { /* niente voce: restano scritta, suono e vibrazione */ }
}

// Ogni 250 ms: aggiorna il countdown del giro, chiama il prossimo e avvisa chi tocca.
function aggiornaGiro() {
  const t = S.room?.tr;
  if (S.room?.status !== 'playing' || t?.fase !== 'tavola' || !t.giro?.inizio) return;
  const g = T.statoGiro(t.giro, ora());
  const st = (aggiornaGiro.st ??= {});
  if (st.chiave !== t.chiave) Object.assign(st, { chiave: t.chiave, idx: null, s: null, finito: g.finito, svela: false });
  if (g.finito && sonoHost() && t.giro.tipo && t.giro.tipo !== 'parola' && !t.giro.svela && !st.svela) svelaGiro(st);
  if (S.trTratto && g.chi !== S.user.uid) document.getElementById('disegno')?.onpointerup?.();
  if (g.finito) {
    if (!st.finito) { st.finito = true; if (sonoHost()) parla('Fine del giro. Ora discutete e votate.'); SEGNALI.fine(); render(); }
    return;
  }
  if (g.idx !== st.idx) {
    st.idx = g.idx;
    if (g.chi) {
      if (sonoHost()) parla(`Tocca a ${nomeDi(g.chi)}`);
      if (g.chi === S.user.uid) navigator.vibrate?.([300, 100, 300]);
    }
    render();
    return;
  }
  const $s = document.getElementById('giro-sec');
  if ($s && g.secondi !== st.s) {
    st.s = g.secondi;
    $s.textContent = g.secondi;
    if (g.secondi <= 3) SEGNALI.tic(g.secondi);
  }
}
setInterval(aggiornaGiro, 250);

const PASSI_TR = ['☀️ Tavola', '🌙 Notte', '🌅 Mattina', '🎯 Prova'];
function paginaTr(corpo, { vivi, fantasma, titolo, sotto = '', azioni = '' }) {
  const t = S.room.tr;
  const finale = t.finale || ['finale', 'finaleVoto'].includes(t.fase);
  const passo = { tavola: 0, ballottaggio: 0, esito: 0, notte: 1, mattina: 2, prova: 3 }[t.fase] ?? 0;
  const giro = t.fase === 'tavola' && t.giro ? T.statoGiro(t.giro, ora()) : null;
  const scelta = SCELTE_FASE.includes(t.fase) && !(giro && !giro.finito); // durante il giro non si vota ancora
  return schermo({
    classe: t.fase === 'notte' ? 'notte' : '',
    passi: finale ? barraPassi(['🏁 Finale'], 0) : barraPassi(PASSI_TR, passo),
    timer: barraTimer(t.fine, t.durata),
    titolo,
    destra: `🙂 ${vivi.length} · ? 😈`,
    sotto,
    corpo: `${fantasma ? '<p class="fantasma">👻 Sei stato eliminato: resti come fantasma, senza parlare dei ruoli!</p>' : ''}${cartaTr()}${corpo}`,
    azioni: `${scelta ? `<p class="muted piccolo stato" id="tr-stato">${statoTr()}</p>` : ''}${azioni}
      ${sonoHost() && SCELTE_FASE.includes(t.fase) ? '<button class="link piccolo" data-action="tr-chiudi">⏭️ Chiudi ora la fase</button>' : ''}`,
  });
}

function vistaRisultatoTr() {
  const r = S.room;
  const res = r.result;
  const eventi = Object.values(res.eventi ?? {});
  const vincitori = Object.values(res.vincitori ?? {});
  const righe = Object.keys(res.ruoli ?? {}).map((u) => `<li>
      <div class="voto-chi">${pillTr(res.ruoli[u], nomeDi(u))}<small>${vincitori.includes(u) ? '🏆 ' : ''}${res.vivi?.[u] ? '🙂 arrivato alla fine' : esc(uscita(u, eventi) ?? 'uscito')}</small></div>
      <strong>${res.punti?.[u] ? conSegno(res.punti[u].totale) : ''}</strong></li>`).join('');
  return schermo({
    corpo: `<div class="banner ${res.vincitore}">Vincono i ${res.vincitore === G.CATTIVI ? 'Traditori' : 'Fedeli'}!</div>
      ${res.nTraditori ? `<p class="muted piccolo centro">I Traditori erano ${res.nTraditori}.</p>` : ''}
      <section class="panel compatto"><ul class="list">${righe}</ul></section>`,
    azioni: `<div class="riga-bottoni"><button data-action="dettagli">📜 Com'è andata</button><button data-action="menu-classifica">🏆 Classifica</button></div>
      ${sonoHost() ? '<button class="primary full grande" data-action="nuova">🔄 Nuova partita</button>'
    : '<div class="attesa"><span class="puntini"></span> Il capo stanza avvia la prossima</div>'}`,
  });
}

function dettagliTr(res) {
  const eventi = Object.values(res.eventi ?? {});
  const racconto = eventi.map((e) => {
    const n = (u) => esc(nomeDi(u));
    return {
      espulso: `☀️ Giorno ${e.g}: espulso ${n(e.uid)} (${T.EMOJI[e.ruolo]} ${e.ruolo})`,
      nessuno: `☀️ Giorno ${e.g}: nessuno espulso`,
      pari: `⚖️ Giorno ${e.g}: parità, ballottaggio`,
      ucciso: `🌙 Notte ${e.g}: ucciso ${n(e.uid)}`,
      salvo: `🌙 Notte ${e.g}: uno scudo ha salvato la vittima`,
      finale: `🏁 Finale: espulso ${n(e.uid)} (${T.EMOJI[res.ruoli?.[e.uid]] ?? ''} ${res.ruoli?.[e.uid] ?? ''})`,
      continua: `🏁 Finale: ${Object.values(e.chi ?? {}).map(n).join(', ')} ${Object.values(e.chi ?? {}).length > 1 ? 'hanno' : 'ha'} voluto continuare`,
      cielo: `🏁 Finale: tutti al ${G.EMOJI_CIELO}, si chiude`,
    }[e.tipo];
  }).filter(Boolean);
  const premiVinti = Object.values(res.premiVinti ?? {}).map((p) => `${T.PREMI[p.premio]?.emoji ?? ''} Giorno ${p.g}: qualcuno ha vinto ${T.PREMI[p.premio]?.nome ?? p.premio}${PR.TIPI[p.tipo] ? ` (${PR.TIPI[p.tipo].emoji} ${PR.TIPI[p.tipo].nome})` : ''}`);
  const parole = Object.entries(res.fiducia ?? res.parole ?? {}).map(([g, f]) => (f.tipo === 'domanda'
    ? `Giorno ${g}: ❓ <strong>${esc(f.vera)}</strong> (ai Traditori: ${esc(f.finta)})`
    : f.tipo === 'disegno' ? `Giorno ${g}: ✏️ si disegnava <strong>${esc(f.soggetto)}</strong>`
      : `Giorno ${g}: 🗝️ <strong>${esc(f.parola)}</strong> (${esc(f.categoria)})`));
  return `<h2>📜 Com'è andata</h2><ul class="fatti">${racconto.map((x) => `<li>${x}</li>`).join('')}</ul>
    <h3>🎁 Premi delle prove</h3>${premiVinti.length ? `<ul class="fatti">${premiVinti.map((x) => `<li>${x}</li>`).join('')}</ul>` : '<p class="muted">Nessuno ha vinto premi.</p>'}
    ${parole.length ? `<h3>🗝️ Le prove di fiducia</h3><ul class="fatti">${parole.map((x) => `<li>${x}</li>`).join('')}</ul>` : ''}
    <h3>📊 Come sono arrivati i punti</h3><ul class="list">${Object.keys(res.ruoli ?? {}).map((u) => `<li><span>${esc(nomeDi(u))}</span>
      <span class="muted" style="text-align:right">${Object.values(res.punti?.[u]?.voci ?? {}).map((v) => `${esc(v.m)} ${conSegno(v.p)}`).join('<br>') || 'nessun punto'}</span></li>`).join('')}</ul>
    <button class="full" data-action="foglio-chiudi">Chiudi</button>`;
}

// ---------- timer di discussione ----------
// Barra sottile in alto che si consuma; negli ultimi 30 secondi diventa rossa e pulsa piano.
// Avvisi a step (5, 2 e 1 minuto), segnale forte a 30 secondi e countdown grande da 10, con suono e vibrazione.

// Suoni sintetizzati, niente file. I browser fanno partire l'audio solo dopo un tocco, quindi lo sblocco al primo.
let audio;
function sbloccaAudio() {
  try {
    audio ??= new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state === 'suspended') audio.resume();
  } catch { /* niente audio: restano scritte e vibrazione */ }
}
document.addEventListener('pointerdown', sbloccaAudio, { capture: true, passive: true });

function bip(freq, durata = 0.15, volume = 0.3, dopo = 0) {
  if (!audio || audio.state !== 'running') return;
  const t = audio.currentTime + dopo;
  const osc = audio.createOscillator();
  const gain = audio.createGain();
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(volume, t + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + durata);
  osc.connect(gain).connect(audio.destination);
  osc.start(t);
  osc.stop(t + durata + 0.05);
}

const SEGNALI = {
  passo: () => { bip(660); bip(880, 0.15, 0.3, 0.18); navigator.vibrate?.([120, 80, 120]); },
  trenta: () => { for (const d of [0, 0.22, 0.44]) bip(988, 0.16, 0.4, d); navigator.vibrate?.([200, 100, 200, 100, 200]); },
  tic: (n) => { bip(n <= 3 ? 1175 : 880, 0.09, 0.35); navigator.vibrate?.(n <= 3 ? 90 : 40); },
  fine: () => { bip(523, 0.25, 0.45); bip(392, 0.6, 0.45, 0.25); navigator.vibrate?.([400, 150, 400]); },
};
const STEP_MINUTI = [5, 2, 1];

// Numero gigante al centro dello schermo negli ultimi 10 secondi (non blocca i tocchi: si può ancora votare).
function countdown(testo) {
  let $c = document.getElementById('countdown');
  if (!testo) { $c?.classList.remove('mostra'); return; }
  if (!$c) { $c = document.createElement('div'); $c.id = 'countdown'; $c.setAttribute('aria-live', 'assertive'); document.body.append($c); }
  $c.textContent = testo;
  $c.classList.remove('mostra'); void $c.offsetWidth; $c.classList.add('mostra'); // riparte l'animazione
}

function segnaliTimer(fine, durata, resta) {
  const st = aggiornaTimer.stato;
  const s = Math.ceil(resta / 1000);
  // nuovo timer (o pagina aperta a metà): gli step già passati non suonano
  if (st?.fine !== fine) {
    aggiornaTimer.stato = { fine, sentiti: new Set([...STEP_MINUTI.map((m) => m * 60), 30].filter((x) => s <= x || durata <= x * 1000)), ultimoS: s, finito: resta === 0 };
    return;
  }
  for (const m of STEP_MINUTI) {
    if (s <= m * 60 && !st.sentiti.has(m * 60)) { st.sentiti.add(m * 60); SEGNALI.passo(); toast(`⏱️ ${m === 1 ? 'Manca 1 minuto' : `Mancano ${m} minuti`}`); }
  }
  if (s <= 30 && !st.sentiti.has(30)) { st.sentiti.add(30); SEGNALI.trenta(); toast('⏱️ Ultimi 30 secondi!'); }
  if (s !== st.ultimoS) {
    st.ultimoS = s;
    if (s > 0 && s <= 10) { SEGNALI.tic(s); countdown(String(s)); }
  }
  if (resta === 0 && !st.finito) {
    st.finito = true;
    SEGNALI.fine();
    countdown('⏰');
    setTimeout(() => countdown(null), 1800);
  }
  if (s > 10 && !st.finito) countdown(null);
}

function aggiornaTimer() {
  const $timer = document.querySelectorAll('.timer[data-fine]');
  if (!$timer.length) countdown(null);
  for (const $t of $timer) {
    const fine = Number($t.dataset.fine);
    const resta = Math.max(0, fine - ora());
    const durata = Number($t.dataset.durata) || 1;
    const s = Math.ceil(resta / 1000);
    $t.querySelector('.timer-testo').textContent = resta ? `⏱️ ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : '⏰ Tempo scaduto';
    $t.querySelector('.timer-barra').style.width = `${(resta / durata) * 100}%`;
    $t.classList.toggle('ultimi', resta > 0 && resta <= 30_000);
    $t.classList.toggle('scaduto', resta === 0);
    segnaliTimer(fine, durata, resta);
    if (resta === 0 && !$t.dataset.chiuso) { $t.dataset.chiuso = '1'; render(); } // blocca i bottoni del voto
  }
}
setInterval(aggiornaTimer, 250);

// ---------- regolamento ----------
function mostraRegole() {
  const ruoli = [
    ['Cittadino', 'Nessun potere: ragiona e vota bene.'],
    ['Cittadina', 'Come il Cittadino.'],
    ['Testimone', 'Sa se c\'è un altro Testimone in gioco.'],
    ['Investigatore', 'Vede una delle 3 carte scartate, quindi sa un ruolo che non è in gioco.'],
    ['Investigatrice', 'Come l\'Investigatore (possono vedere la stessa carta).'],
    ['Avvocato', 'Sa che un altro giocatore, estratto a caso, è buono.'],
    ['Assassino', 'Conosce gli altri assassini. Non deve farsi votare.'],
    ['Mitomane', 'Sa chi sono gli assassini e vince con loro: deve farsi votare al posto loro.'],
  ];
  const $d = document.createElement('dialog');
  $d.className = 'mazzo regole';
  $d.innerHTML = `
    <h2>📖 Regole</h2>
    <p>Ognuno riceve una carta segreta: si gioca da ${G.MIN_GIOCATORI} a ${G.MAX_GIOCATORI}, con ${G.CARTE_EXTRA} carte in più che restano scartate, quindi non tutti i ruoli sono per forza in gioco.</p>
    <ul class="list">${ruoli.map(([r, t]) => `<li><span>${pillola(r)}</span><span class="muted" style="text-align:right">${t}</span></li>`).join('')}</ul>
    <h2>Voto</h2>
    <p>Si discute e poi ognuno vota chi pensa sia un assassino, oppure ${G.EMOJI_CIELO} <strong>Cielo</strong> se pensa che non ce ne siano. Non si può votare sé stessi. Il voto si può cambiare finché non si chiude. Se c'è il timer, allo scadere chi non ha votato vota il cielo.</p>
    <p>Contano <strong>solo i voti dei buoni</strong>. Un voto è giusto se va a un assassino, o al cielo quando non ci sono assassini.</p>
    <ul class="fatti">
      <li>Più voti giusti che sbagliati: vincono i buoni.</li>
      <li>Più voti sbagliati: vincono i cattivi.</li>
      <li>Parità: vincono i cattivi se almeno un voto sbagliato è andato al Mitomane, altrimenti pareggio.</li>
    </ul>
    <h2>Punti</h2>
    <ul class="fatti">
      <li>Squadra vincente: <strong>+${G.PUNTI.vittoria}</strong> a testa (col pareggio nessuno).</li>
      <li>Buoni: voto giusto +${G.PUNTI.votoGiusto}, cielo giusto +${G.PUNTI.cieloGiusto}, voto sbagliato ${G.PUNTI.votoSbagliato} (${G.PUNTI.votoSbagliatoConIndizio} per Investigatori e Avvocato).</li>
      <li>Assassino che nessun buono vota: +${G.PUNTI.assassinoInvisibile}. Mitomane: +${G.PUNTI.votoAlMitomane} per ogni buono che lo vota (max +${G.PUNTI.maxMitomane}).</li>
      <li>Serie di vittorie nella stessa stanza: +1 alla terza di fila, +2 alla quarta, +3 dalla quinta.</li>
    </ul>
    <h2>😈 Modalità Traditori (da ${T.MIN} a ${T.MAX} giocatori)</h2>
    <p>Il capo stanza la attiva in lobby. Da ${T.MIN_TRADITORI} a ${T.MAX_TRADITORI} ${pillTr(T.TRADITORE, 'Traditori')}, estratti a caso: quanti siano lo sanno solo loro, e si conoscono tra loro; tutti gli altri sono ${pillTr(T.FEDELE, 'Fedeli')}.</p>
    <ul class="fatti">
      <li><strong>Prova di fiducia</strong>, ogni giorno prima del voto, a rotazione. 🗝️ <em>Parola segreta</em>: i Fedeli hanno una parola, i Traditori solo la categoria; ognuno dice una parola collegata. ❓ <em>Domanda sfasata</em>: i Traditori ricevono una domanda diversa; ognuno risponde con un numero, poi si scopre la domanda vera. ✏️ <em>Disegno a pezzi</em>: ognuno aggiunge un tratto allo stesso disegno, ma i Traditori non sanno cosa si disegna. L'app chiama ognuno a voce e dà 10 secondi a testa; poi si discute e si vota. Solo il primo giorno si può votare ${G.EMOJI_CIELO} Nessuno.</li>
      <li><strong>Tavola rotonda</strong>: si espelle il più votato, che rivela il ruolo. Parità: ballottaggio tra i pari, poi sorte. I voti diventano pubblici.</li>
      <li><strong>Notte</strong>: i Traditori scelgono chi uccidere; i Fedeli dicono chi sospettano (al mattino si vede il conteggio anonimo).</li>
      <li><strong>Prova</strong>: un minigioco sul telefono. Chi vince riceve in segreto un premio estratto a caso (tutti lo scoprono a fine partita): ${T.PREMI.scudo.emoji} Scudo (${T.PREMI.scudo.spiega}), ${T.PREMI.pugnale.emoji} Pugnale (${T.PREMI.pugnale.spiega}) o ${T.PREMI.busta.emoji} Busta (${T.PREMI.busta.spiega}).</li>
      <li><strong>Monete</strong>: alla prima partita nella stanza si parte con ${T.MONETE_INIZIALI} 🪙, poi si riparte con quelle avanzate. Nelle prove il 2°, 3° e 4° ne guadagnano ${T.MONETE_PIAZZA.slice(1).join(', ')}; all'asta silenziosa si puntano in segreto e chi offre di più paga e prende il premio. Le monete avanzate non danno punti ma restano per la partita dopo.</li>
      <li><strong>Finale</strong> a ${T.SOGLIA_FINALE}: prima ognuno sceglie se finire. Se tutti scelgono ${G.EMOJI_CIELO} Finiamo qui la partita finisce; se anche uno solo vuole continuare viene detto a tutti, si vota ed esce il più votato senza rivelarne il ruolo, poi si sceglie di nuovo. Con 2 rimasti si chiude.</li>
      <li>Vincono i Fedeli se espellono tutti i Traditori; vincono i Traditori se alla fine ne resta almeno uno.</li>
      <li>Chi viene eliminato diventa 👻 fantasma: niente più voti, ma scommette su chi verrà espulso.</li>
      <li>Punti: squadra vincente +${T.PUNTI.vittoria}; Fedele che vota un Traditore +${T.PUNTI.votoTraditore}, un Fedele ${T.PUNTI.votoFedele}; sospetto notturno giusto +${T.PUNTI.sospettoGiusto}; Traditore mai scoperto +${T.PUNTI.traditoreVivo}; scommessa giusta +${T.PUNTI.scommessa}; vincitori ancora vivi +${T.PUNTI.montepremi} per ogni prova giocata.</li>
    </ul>
    <button class="primary full" data-chiudi>Chiudi</button>`;
  $d.addEventListener('click', (e) => { if (e.target === $d || e.target.closest('[data-chiudi]')) $d.close(); });
  $d.addEventListener('close', () => $d.remove());
  document.body.append($d);
  $d.showModal();
}

// ---------- eventi ----------

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const { action, id, uid, nome } = el.dataset;
  const restaNelMenu = ['menu-pagina', 'menu-indietro', 'menu-chiudi', 'rimuovi', 'elimina-stanza', 'svuota-db'];
  if (el.closest('dialog.menu') && !restaNelMenu.includes(action)) chiudiMenu();
  const azioni = {
    menu: apriMenu,
    'menu-chiudi': chiudiMenu,
    'menu-pagina': () => { S.menuPagina = id; aggiornaMenu(); document.querySelector('dialog.menu input')?.focus(); },
    'menu-indietro': () => { S.menuPagina = null; aggiornaMenu(); },
    'menu-classifica': () => { apriMenu(); S.menuPagina = 'classifica'; aggiornaMenu(); },
    aiuto: () => { const g = guidaCorrente(); if (g) mostraGuida(g, true); },
    'crea-apri': () => apriFoglio('crea'),
    'vota-apri': () => { if (!S.mioVoto) apriFoglio('voto'); },
    scegli: () => { if (S.scelta && S.scelta !== uid) S.cambi++; S.scelta = uid; aggiornaFoglio(); },
    dettagli: () => apriFoglio('dettagli'),
    'dettagli-off': () => apriFoglio('dettagli-off'),
    'foglio-chiudi': chiudiFoglio,
    'tr-apri': () => apriFoglio('tr', { chiave: S.room.tr.chiave }),
    'tr-scegli': () => { S.scelta = uid; aggiornaFoglio(); },
    'tr-diretta': () => { S.scelta = uid; tenta(inviaScelta); },
    login: () => tenta(login),
    ospite: () => tenta(() => signInAnonymously(auth)),
    logout: () => {
      if (S.user?.isAnonymous && !confirm('Sei entrato come ospite: uscendo perdi questo profilo e non potrai rientrare nelle stanze dove sei. Uscire comunque?')) return;
      tenta(() => signOut(auth));
    },
    entra: () => tenta(() => entraInStanza(id)),
    'elimina-stanza': () => tenta(() => eliminaStanza(id)),
    'svuota-db': () => sonoBoss() && tenta(svuotaDatabase),
    esci: () => tenta(esciDallaStanza),
    rimuovi: () => tenta(() => rimuoviGiocatore(uid)),
    avvia: () => tenta(avviaPartita),
    gira: () => { S.coperta = !S.coperta; if (!S.coperta && S.room) sessionStorage.setItem('lupussino.carta', `${S.roomId}:${S.room.round}`); render(); },
    mazzo: apriMazzo,
    conferma: () => tenta(confermaVoto),
    'cambia-voto': () => { cambiaVoto(); apriFoglio('voto'); },
    'chiudi-stanza': () => tenta(chiudiStanza),
    collega: () => tenta(collegaGoogle),
    regole: mostraRegole,
    'annulla-cambio': () => { S.cambiando = false; S.scelta = null; render(); },
    classifica: () => tenta(apriClassifica),
    indietro: () => { S.vista = null; render(); },
    nuova: () => tenta(nuovaPartita),
    'off-apri': apriOffline,
    'rete-apri': () => { S.vista = 'rete'; render(); },
    'rete-indietro': () => { S.vista = null; if (S.rete && !S.room) chiudiRete(); render(); },
    'rete-riprendi': () => { S.vista = null; tenta(riprendiCapo); },
    'rete-unisciti': () => tenta(async () => { preparaNome(S.nome); await uniscitiRete(); }),
    'rete-aggiungi': aggiungiTelefono,
    'rete-ricollega': uniscitiRete,
    'rete-leggi-capo': () => dialogo.avanti?.(),
    'rete-annulla': chiudiDialogo,
    'off-chiudi': chiudiOffline,
    'off-aggiungi': () => aggiungiOff(uid, nome),
    'off-togli': () => togliOff(uid),
    'off-via': distribuisciOff,
    'off-setup': () => { S.off = { fase: 'setup', giocatori: S.off.giocatori, ospiti: S.off.ospiti }; salvaOff(); },
    'off-eccomi': eccomiOff,
    'off-passa': passaOff,
    'off-sbircia': () => sbirciaOff(uid),
    'off-discuti': () => { Object.assign(S.off, { fase: 'discussione', mostra: false }); salvaOff(); },
    'off-vota': () => { Object.assign(S.off, { fase: 'voto', indice: 0, mostra: false }); salvaOff(); },
    'off-scegli': () => scegliOff(uid),
    'off-conferma': votaOff,
    'off-ricambia': () => ricambiaOff(uid),
    'off-risultato': concludiOff,
    'tr-invia': () => tenta(inviaScelta),
    'tr-cambia': () => {
      S.trCambia = true;
      S.scelta = S.trMio?.b ?? S.trMio?.scommessa ?? null;
      render();
      if (!S.sceltaTr?.diretta) apriFoglio('tr', { chiave: S.room.tr.chiave });
    },
    'tr-avanti': () => tenta(trAvanti),
    'tr-giro': () => tenta(avviaGiro),
    'tr-chiudi': () => sonoHost() && confirm('Chiudere adesso questa fase? Chi non ha ancora scelto resta senza scelta.') && tenta(() => trChiudi(S.room.tr.chiave)),
  };
  azioni[action]?.();
});

document.addEventListener('change', (e) => {
  if (e.target.dataset.change === 'tr-pugnale') { S.trPugnale = e.target.checked; return; }
  if (!sonoHost()) return;
  if (e.target.dataset.change === 'timer') tenta(() => update(roomRef(), { timer: Number(e.target.value) || TIMER_DEFAULT }));
  if (e.target.dataset.change === 'traditori') tenta(() => update(roomRef(), { modalita: e.target.checked ? 'traditori' : null }));
  if (e.target.dataset.change === 'timer-attivo') tenta(() => update(roomRef(), { timer: e.target.checked ? TIMER_DEFAULT : 0 }));
});

// Mentre si trascina lo slider il numero si aggiorna subito; il salvataggio avviene al rilascio.
document.addEventListener('input', (e) => {
  if (e.target.dataset.change === 'timer') document.getElementById('timer-valore').textContent = `${e.target.value} min`;
});

document.addEventListener('submit', (e) => {
  const form = e.target.closest('[data-form]');
  if (!form) return;
  e.preventDefault();
  const valore = new FormData(form).get('nome') ?? '';
  if (form.dataset.form === 'nome') tenta(async () => { await salvaNome(valore); S.menuPagina = null; render(); });
  if (form.dataset.form === 'crea') {
    chiudiFoglio();
    const modo = new FormData(form).get('modo') ?? 'online';
    if (modo === 'telefono') apriOffline();
    else if (modo === 'rete') tenta(async () => { preparaNome(S.nome); await creaStanzaRete(valore); });
    else tenta(() => creaStanza(valore));
  }
  if (form.dataset.form === 'off-nuovo') aggiungiOff(null, valore);
  if (form.dataset.form === 'rete-codice') dialogo.codice?.(String(new FormData(form).get('codice') ?? '').trim());
  if (form.dataset.form === 'rete') {
    const come = e.submitter?.value ?? 'ospite';
    tenta(async () => {
      preparaNome(valore);
      S.vista = null;
      if (come === 'capo') await creaStanzaRete();
      else await uniscitiRete();
    });
  }
});

// Se il telefono va in background o si cambia app, la carta si ricopre da sola.
document.addEventListener('visibilitychange', () => {
  if (document.hidden && !S.coperta) { S.coperta = true; render(); }
  if (document.hidden && S.off?.mostra) { S.off.mostra = false; salvaOff(); }
  schermoAcceso(); // il blocco schermo acceso si perde quando cambi app
});
