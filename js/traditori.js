// Modalità Traditori: logica pura (niente Firebase, niente DOM), testata in test/traditori.test.mjs.
// Fedeli contro Traditori, partita lunga a eliminazione: tavola rotonda di giorno, omicidio di notte,
// prove per scudi, pugnali e buste, finale a 4 col voto al cielo.
import { casuale, mescola, CIELO, BUONI, CATTIVI } from './game.js';

export const MIN = 7;
export const MAX = 16;
export const SOGLIA_FINALE = 4; // da qui niente più notti né prove: si vota "finiamo qui" o si espelle ancora

export const FEDELE = 'Fedele';
export const TRADITORE = 'Traditore';
export const EMOJI = { [FEDELE]: '😇', [TRADITORE]: '😈' };
export const PREMI = {
  scudo: { emoji: '🛡️', nome: 'Scudo', spiega: 'ti salva da un omicidio notturno' },
  pugnale: { emoji: '🗡️', nome: 'Pugnale', spiega: 'il tuo voto alla tavola rotonda vale doppio, una volta' },
  busta: { emoji: '✉️', nome: 'Busta', spiega: 'tre nomi: almeno uno è un Traditore' },
};

// Durate delle fasi (la tavola rotonda usa il timer di discussione della stanza, dopo il giro di parole).
export const DURATA = { notte: 90_000, prova: 90_000, ballottaggio: 120_000, finale: 60_000, finaleVoto: 120_000 };
export const CONTINUA = '__continua__'; // nel finale: "non finiamo, votiamo ancora"

// Giro di parole: l'app chiama ognuno a voce; 1 s per l'annuncio e 10 s per dire la parola.
export const GIRO = { annuncio: 1000, parola: 10_000 };
export const PASSO_GIRO = GIRO.annuncio + GIRO.parola;
export function statoGiro(giro, adesso) {
  const ordine = Object.values(giro?.ordine ?? {});
  if (!giro?.inizio) return { partito: false, ordine };
  const passato = adesso - giro.inizio;
  if (passato < 0) return { partito: true, attesa: true, ordine, idx: -1 };
  const idx = Math.floor(passato / PASSO_GIRO);
  if (idx >= ordine.length) return { partito: true, finito: true, ordine };
  const nel = passato - idx * PASSO_GIRO;
  const secondi = Math.min(10, Math.ceil((GIRO.parola - Math.max(0, nel - GIRO.annuncio)) / 1000));
  return { partito: true, ordine, idx, chi: ordine[idx], prossimo: ordine[idx + 1] ?? null, secondi };
}
export const durataGiro = (giro) => Object.values(giro?.ordine ?? {}).length * PASSO_GIRO;

export const puoGiocare = (n) => n >= MIN && n <= MAX;

// Il numero di Traditori è segreto: da 1 a 3, estratto a caso a ogni partita.
export const MIN_TRADITORI = 1;
export const MAX_TRADITORI = 3;
export const numeroTraditori = (rng = casuale) => MIN_TRADITORI + Math.floor(rng() * (MAX_TRADITORI - MIN_TRADITORI + 1));

export const squadra = (ruolo) => (ruolo === TRADITORE ? CATTIVI : BUONI);

export function assegnaRuoli(uids, rng = casuale) {
  if (!puoGiocare(uids.length)) throw new Error(`Servono da ${MIN} a ${MAX} giocatori.`);
  const mischiati = mescola(uids, rng);
  const k = numeroTraditori(rng);
  return Object.fromEntries(mischiati.map((u, i) => [u, i < k ? TRADITORE : FEDELE]));
}

// Parola segreta, una nuova ogni giorno: i Fedeli hanno la parola, i Traditori solo la categoria.
export const PAROLE = {
  Vacanze: ['spiaggia', 'montagna', 'campeggio', 'crociera', 'valigia', 'ombrellone'],
  Cucina: ['lasagna', 'tiramisù', 'carbonara', 'pizza', 'risotto', 'parmigiana'],
  Animali: ['giraffa', 'pinguino', 'canguro', 'polpo', 'elefante', 'gufo'],
  Sport: ['calcio', 'tennis', 'sci', 'nuoto', 'pallavolo', 'boxe'],
  Mestieri: ['pompiere', 'dentista', 'pilota', 'cuoco', 'idraulico', 'maestra'],
  Casa: ['divano', 'frigorifero', 'lavatrice', 'specchio', 'lampadario', 'tappeto'],
  Musica: ['chitarra', 'batteria', 'violino', 'karaoke', 'concerto', 'pianoforte'],
  Natale: ['presepe', 'panettone', 'renna', 'albero', 'tombola', 'calza'],
  Città: ['Venezia', 'Napoli', 'Parigi', 'Londra', 'New York', 'Roma'],
  Trasporti: ['treno', 'mongolfiera', 'monopattino', 'traghetto', 'elicottero', 'tram'],
  Scuola: ['lavagna', 'zaino', 'interrogazione', 'gita', 'ricreazione', 'pagella'],
  Feste: ['matrimonio', 'compleanno', 'Capodanno', 'Carnevale', 'laurea', 'battesimo'],
  Film: ['Titanic', 'Il Re Leone', 'Harry Potter', 'Rocky', 'Shrek', 'Frozen'],
  Natura: ['vulcano', 'cascata', 'deserto', 'foresta', 'ghiacciaio', 'arcobaleno'],
};

// usate: categorie già uscite in questa partita (finché ce ne sono, non si ripetono).
export function scegliParola(rng = casuale, usate = []) {
  const libere = Object.keys(PAROLE).filter((c) => !usate.includes(c));
  const categorie = libere.length ? libere : Object.keys(PAROLE);
  const categoria = categorie[Math.floor(rng() * categorie.length)];
  const parole = PAROLE[categoria];
  return { categoria, parola: parole[Math.floor(rng() * parole.length)] };
}

const pesca = (arr, rng) => arr[Math.floor(rng() * arr.length)];
const vivi = (tr) => Object.keys(tr?.vivi ?? {});

// ---------- prove di fiducia (una al giorno, prima della tavola rotonda) ----------
// Si alternano: giorno 1 parola, giorno 2 domanda sfasata, giorno 3 disegno a pezzi, poi di nuovo.
export const FIDUCIA = {
  parola: { emoji: '🗝️', nome: 'Parola segreta', azione: 'dire ad alta voce una parola collegata alla tua' },
  domanda: { emoji: '❓', nome: 'Domanda sfasata', azione: 'dire ad alta voce il tuo numero' },
  disegno: { emoji: '✏️', nome: 'Disegno a pezzi', azione: 'aggiungere un tratto al disegno sul tuo telefono' },
};
export const ORDINE_FIDUCIA = ['parola', 'domanda', 'disegno'];
export const tipoFiducia = (giorno) => ORDINE_FIDUCIA[(giorno - 1) % ORDINE_FIDUCIA.length];

// Fedeli: la domanda vera. Traditori: una simile ma diversa. Si risponde con un numero.
export const DOMANDE = [
  ['Quante volte al mese mangi la pizza?', 'Quante volte al mese vai al cinema?'],
  ['Quante ore dormi a notte?', 'Quante ore passi al telefono al giorno?'],
  ['Quanti caffè bevi al giorno?', 'Quanti messaggi mandi in un\'ora?'],
  ['A che età hai dato il primo bacio?', 'A che età hai preso la patente?'],
  ['Quante paia di scarpe hai?', 'Quanti cugini hai?'],
  ['Quanto spenderesti, in euro, per una cena fuori?', 'Quanto spenderesti, in euro, per un paio di jeans?'],
  ['Quanti minuti ci metti a prepararti la mattina?', 'Quanti minuti dura la tua doccia?'],
  ['Quante volte all\'anno vai in vacanza?', 'Quante volte all\'anno vai dal parrucchiere?'],
  ['Da 1 a 10, quanto ti piace ballare?', 'Da 1 a 10, quanto sei bravo a cucinare?'],
  ['Quante app hai sul telefono?', 'Quanti libri hai letto quest\'anno?'],
  ['Quanti chilometri faresti per un ristorante buono?', 'Quanti chilometri riesci a correre senza fermarti?'],
  ['Quanti anni vorresti vivere?', 'Quanti anni ha la persona più anziana che conosci?'],
  ['Quante volte al giorno apri Instagram?', 'Quante volte al giorno ti lavi le mani?'],
  ['Quanti amici inviteresti al tuo compleanno?', 'Quanti giorni di ferie vorresti all\'anno?'],
  ['Quanti gradi deve fare per andare al mare?', 'Quanti gradi tieni in casa d\'inverno?'],
];

// Cose facili da disegnare a tratti. I Traditori non sanno cosa si disegna.
export const SOGGETTI = ['casa', 'gatto', 'bicicletta', 'albero', 'pesce', 'sole', 'macchina', 'chitarra', 'ombrello', 'castello',
  'nave', 'aereo', 'fiore', 'orologio', 'occhiali', 'cane', 'montagna', 'razzo', 'faro', 'pupazzo di neve', 'farfalla', 'tazza'];

// usate: le chiavi già uscite (categoria, numero della domanda, soggetto), per non ripeterle finché ce ne sono.
export function fiduciaDelGiorno(giorno, usate = [], rng = casuale) {
  const tipo = tipoFiducia(giorno);
  const libero = (tutte) => { const l = tutte.filter((x) => !usate.includes(String(x))); return pesca(l.length ? l : tutte, rng); };
  if (tipo === 'domanda') {
    const i = libero(DOMANDE.map((_, k) => k));
    return { tipo, chiave: String(i), vera: DOMANDE[i][0], finta: DOMANDE[i][1] };
  }
  if (tipo === 'disegno') {
    const soggetto = libero(SOGGETTI);
    return { tipo, chiave: soggetto, soggetto };
  }
  const { categoria, parola } = scegliParola(rng, usate);
  return { tipo, chiave: categoria, categoria, parola };
}

// Cosa vede ognuno sulla carta per la prova di oggi.
export function manoFiducia(f, ruolo, giorno) {
  const t = ruolo === TRADITORE;
  const base = { g: giorno, tipo: f.tipo };
  if (f.tipo === 'domanda') {
    return t ? { ...base, testo: f.finta, nota: 'La tua domanda è diversa da quella dei Fedeli: rispondi con un numero credibile!' }
      : { ...base, testo: f.vera, nota: 'Quando tocca a te rispondi con un numero, ad alta voce. I Traditori hanno una domanda diversa.' };
  }
  if (f.tipo === 'disegno') {
    return t ? { ...base, testo: '❓ Non lo sai', nota: 'Gli altri sanno cosa si disegna: guarda i loro tratti e aggiungine uno credibile.' }
      : { ...base, testo: f.soggetto, nota: 'Quando tocca a te aggiungi un tratto in 10 secondi. I Traditori non sanno cosa si disegna.' };
  }
  return t ? { ...base, testo: `Categoria: ${f.categoria}`, nota: 'Non conosci la parola dei Fedeli: bluffa!' }
    : { ...base, testo: f.parola, nota: `Categoria: ${f.categoria}. I Traditori conoscono solo la categoria.` };
}

// Tratti del disegno: punti normalizzati 0-999, "x,y;x,y;…", al massimo 150 punti.
export function codificaTratto(punti) {
  const passo = Math.max(1, Math.ceil(punti.length / 150));
  return punti.filter((_, i) => i % passo === 0 || i === punti.length - 1)
    .map(([x, y]) => `${Math.max(0, Math.min(999, Math.round(x)))},${Math.max(0, Math.min(999, Math.round(y)))}`).join(';');
}
export const decodificaTratto = (s) => String(s ?? '').split(';').filter(Boolean).map((p) => p.split(',').map(Number))
  .filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));

// Cosa sa ognuno all'inizio: ruolo e compagni (se Traditore). La prova di fiducia arriva a parte (manoFiducia).
export function mani(ruoli, nomi) {
  const traditori = Object.keys(ruoli).filter((u) => ruoli[u] === TRADITORE);
  return Object.fromEntries(Object.entries(ruoli).map(([u, ruolo]) => {
    const t = ruolo === TRADITORE;
    const compagni = traditori.filter((x) => x !== u).map((x) => nomi[x] ?? '???');
    return [u, {
      ruolo,
      squadra: squadra(ruolo),
      info: t
        ? (compagni.length ? `Gli altri Traditori: ${compagni.join(', ')}. Di notte scegliete insieme chi uccidere.`
          : 'Sei l\'unico Traditore: di notte scegli tu chi uccidere. Nessuno sa quanti siete.')
        : 'Sei Fedele: scopri i Traditori ed espellili alla tavola rotonda.',
    }];
  }));
}

// voti: { uid: { b: bersaglio, pugnale?: true } }. Contano solo i votanti ammessi e i bersagli validi.
// Il pugnale vale doppio solo se chi lo usa lo possiede davvero (premi[uid].pugnale).
export function contaVoti(voti, { votanti, bersagli, cielo = false, premi = {} }) {
  const conteggio = {};
  const validi = {};
  const pugnali = [];
  for (const [u, v] of Object.entries(voti ?? {})) {
    if (!votanti.includes(u) || !v) continue;
    const b = v.b;
    if (b === u) continue;
    if (!(b === CIELO ? cielo : bersagli.includes(b))) continue;
    const doppio = !!v.pugnale && !!premi[u]?.pugnale && b !== CIELO;
    if (doppio) pugnali.push(u);
    validi[u] = doppio ? { b, x2: true } : { b };
    conteggio[b] = (conteggio[b] ?? 0) + (doppio ? 2 : 1);
  }
  const max = Math.max(0, ...Object.values(conteggio));
  const primi = Object.keys(conteggio).filter((b) => conteggio[b] === max && max > 0);
  return { conteggio, validi, pugnali, primi };
}

// Esito della tavola rotonda. Il primo giorno vale anche il cielo: se è il più votato non esce nessuno.
// Parità tra nomi: ballottaggio (o, se è già un ballottaggio, estrazione a caso tra i pari).
export function esitoTavola({ primi }, { ballottaggio = false, rng = casuale } = {}) {
  if (!primi.length) return { nessuno: true };
  if (primi.includes(CIELO)) return { nessuno: true };
  if (primi.length === 1) return { espulso: primi[0] };
  if (ballottaggio) return { espulso: pesca(primi, rng), sorteggio: primi };
  return { pari: primi };
}

// Notte: i Traditori vivi votano una vittima tra i Fedeli vivi. Vince la più votata, parità a sorte;
// se nessuno ha scelto, la vittima è estratta a caso. Lo scudo salva e si consuma.
export function esitoNotte(scelte, { ruoli, tr, premi = {}, rng = casuale }) {
  const traditoriVivi = vivi(tr).filter((u) => ruoli[u] === TRADITORE);
  const fedeliVivi = vivi(tr).filter((u) => ruoli[u] !== TRADITORE);
  if (!fedeliVivi.length) return { nessuno: true };
  const conta = {};
  for (const [u, b] of Object.entries(scelte ?? {})) {
    if (traditoriVivi.includes(u) && fedeliVivi.includes(b)) conta[b] = (conta[b] ?? 0) + 1;
  }
  const max = Math.max(0, ...Object.values(conta));
  const primi = Object.keys(conta).filter((b) => conta[b] === max && max > 0);
  const vittima = primi.length ? pesca(primi, rng) : pesca(fedeliVivi, rng);
  if (premi[vittima]?.scudo) return { salvo: vittima };
  return { ucciso: vittima };
}

// Chi vince adesso (o null se si continua): senza Traditori vivi vincono i Fedeli.
export function vincitoreSubito(tr, ruoli) {
  const v = vivi(tr);
  if (!v.some((u) => ruoli[u] === TRADITORE)) return BUONI;
  if (!v.some((u) => ruoli[u] !== TRADITORE)) return CATTIVI;
  return null;
}

// Fine del finale: almeno un Traditore vivo → vincono i Traditori.
export const vincitoreFinale = (tr, ruoli) => (vivi(tr).some((u) => ruoli[u] === TRADITORE) ? CATTIVI : BUONI);

// Finale, primo tempo: tutti scelgono se finire (cielo) o continuare. Basta uno che vuole continuare
// e si vota per tutti. Chi non sceglie in tempo conta come cielo.
export function esitoSceltaFinale(voti, { votanti }) {
  const continua = votanti.filter((u) => voti?.[u]?.b === CONTINUA);
  return continua.length ? { continua } : { fine: true };
}

// Finale, secondo tempo: si espelle il più votato (parità a sorte), senza rivelarne il ruolo.
export function esitoVotoFinale(voti, { votanti, rng = casuale }) {
  const nomi = {};
  for (const u of votanti) {
    const b = voti?.[u]?.b;
    if (b && b !== u && votanti.includes(b)) nomi[b] = (nomi[b] ?? 0) + 1;
  }
  if (!Object.keys(nomi).length) return { nessuno: true };
  const max = Math.max(...Object.values(nomi));
  const primi = Object.keys(nomi).filter((b) => nomi[b] === max);
  return { espulso: pesca(primi, rng), ...(primi.length > 1 && { sorteggio: primi }) };
}

// Busta: un Traditore vivo e due altri vivi a caso (mai chi la riceve), mescolati.
export function busta(ricevente, { ruoli, tr, rng = casuale }) {
  const v = vivi(tr).filter((u) => u !== ricevente);
  const traditori = v.filter((u) => ruoli[u] === TRADITORE);
  if (!traditori.length) return [];
  const t = pesca(traditori, rng);
  const altri = mescola(v.filter((u) => u !== t), rng).slice(0, 2);
  return mescola([t, ...altri], rng);
}

// ---------- prove, premi e monete ----------
export const MONETE_INIZIALI = 10;
// Le monete restano intere da una partita all'altra nella stessa stanza; chi è nuovo parte da 10.
export const moneteIniziali = (uids, salvate = {}) => Object.fromEntries(uids.map((u) => [u, Number.isInteger(salvate?.[u]) && salvate[u] >= 0 ? salvate[u] : MONETE_INIZIALI]));
export const MONETE_PIAZZA = [0, 3, 2, 1]; // il 1° prende il premio, 2°, 3° e 4° prendono monete

// Classifica di una prova tra i vivi: più punti, poi meno tempo.
export function classificaProva(risultati, { tr }) {
  return Object.entries(risultati ?? {})
    .filter(([u, r]) => tr.vivi?.[u] && r && Number.isFinite(r.ms))
    .sort(([, a], [, b]) => (b.punti ?? 0) - (a.punti ?? 0) || a.ms - b.ms)
    .map(([u]) => u);
}

// Prossima prova: mai la stessa due volte finché non sono uscite tutte (giocate: tipi già usati in questa partita).
export function prossimaProva(tipi, giocate = [], rng = casuale) {
  const fatte = new Set(giocate);
  const nuove = tipi.filter((x) => !fatte.has(x));
  const tipo = pesca(nuove.length ? nuove : tipi, rng);
  return { tipo, giocate: nuove.length ? [...giocate, tipo] : [tipo] };
}

// Il premio è estratto a caso tra quelli che il vincitore non ha già (la busta è sempre possibile).
// Lo sa solo lui finché la partita non finisce.
export function premioCasuale(posseduti = {}, rng = casuale) {
  return pesca([...['scudo', 'pugnale'].filter((p) => !posseduti[p]), 'busta'], rng);
}

// Asta silenziosa: vince l'offerta più alta (valida: intera, tra 1 e le monete che hai).
// Parità: vince chi ha offerto per primo (at = ora del server); senza orari, a sorte.
export function esitoAsta(offerte, { tr, monete = {}, rng = casuale }) {
  const valide = Object.entries(offerte ?? {})
    .filter(([u, o]) => tr.vivi?.[u] && Number.isInteger(o?.offerta) && o.offerta > 0 && o.offerta <= (monete[u] ?? 0));
  if (!valide.length) return { vincitore: null };
  const max = Math.max(...valide.map(([, o]) => o.offerta));
  const pari = valide.filter(([, o]) => o.offerta === max);
  if (pari.length === 1) return { vincitore: pari[0][0], offerta: max };
  const conOra = pari.filter(([, o]) => Number.isFinite(o.at)).sort(([, a], [, b]) => a.at - b.at);
  if (conOra.length) return { vincitore: conOra[0][0], offerta: max, primoA: true };
  return { vincitore: pesca(pari.map(([u]) => u), rng), offerta: max, sorteggio: pari.map(([u]) => u) };
}

// ---------- punti ----------
export const PUNTI = {
  vittoria: 10,
  votoTraditore: 2,   // Fedele che vota un Traditore alla tavola rotonda
  votoFedele: -1,     // Fedele che vota un altro Fedele
  sospettoGiusto: 1,  // sondaggio notturno su un Traditore
  traditoreVivo: 3,   // Traditore arrivato alla fine senza farsi scoprire
  scommessa: 1,       // fantasma che indovina l'espulso
  montepremi: 1,      // ai vincitori ancora vivi, per ogni prova giocata
};

// storia (dal segreto del capo): { voti: {chiave: {uid: b}}, sondaggi: {giorno: {uid: b}}, scommesse: {chiave: {uid: b, espulso}}, prove: n, monete: {uid: n} }
const n = (k, uno, tanti) => `${k} ${k === 1 ? uno : tanti}`;

export function punteggi(ruoli, tr, storia, vincitore) {
  const t = (u) => ruoli[u] === TRADITORE;
  const punti = {};
  for (const u of Object.keys(ruoli)) {
    const voci = [];
    const vinto = squadra(ruoli[u]) === vincitore;
    if (vinto) voci.push({ m: 'Squadra vincente', p: PUNTI.vittoria });
    if (!t(u)) {
      let giusti = 0; let sbagliati = 0;
      for (const voti of Object.values(storia.voti ?? {})) {
        const b = voti?.[u];
        if (!b || b === CIELO || !(b in ruoli)) continue;
        if (t(b)) giusti++; else sbagliati++;
      }
      if (giusti) voci.push({ m: `${n(giusti, 'voto', 'voti')} a un Traditore`, p: giusti * PUNTI.votoTraditore });
      if (sbagliati) voci.push({ m: `${n(sbagliati, 'voto', 'voti')} a un Fedele`, p: sbagliati * PUNTI.votoFedele });
      const sospetti = Object.values(storia.sondaggi ?? {}).filter((s) => t(s?.[u])).length;
      if (sospetti) voci.push({ m: `${n(sospetti, 'sospetto giusto', 'sospetti giusti')} di notte`, p: sospetti * PUNTI.sospettoGiusto });
    }
    if (t(u) && tr.vivi?.[u]) voci.push({ m: 'Mai scoperto', p: PUNTI.traditoreVivo });
    const scommesse = Object.values(storia.scommesse ?? {}).filter((s) => s?.espulso && s[u] === s.espulso).length;
    if (scommesse) voci.push({ m: `${n(scommesse, 'scommessa vinta', 'scommesse vinte')} da fantasma`, p: scommesse * PUNTI.scommessa });
    if (vinto && tr.vivi?.[u] && storia.prove) voci.push({ m: `Montepremi (${storia.prove} prove)`, p: storia.prove * PUNTI.montepremi });
    punti[u] = { totale: voci.reduce((s, v) => s + v.p, 0), voci };
  }
  return punti;
}
