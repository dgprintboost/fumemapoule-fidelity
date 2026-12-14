import '../style.css'
import { onAuthStateChanged, signInWithEmailAndPassword, signOut } from 'firebase/auth'
import { collection, doc, getCountFromServer, getDoc, serverTimestamp, writeBatch } from 'firebase/firestore'
import QrScanner from 'qr-scanner'
import { CARDS, STAMPS_FOR_REWARD, parseQrPayload, stampsOf } from '../lib/cards.js'
import { STAFF_APP_NAME, initFirebase } from '../lib/firebase.js'

// Instance Firebase propre à l'espace équipe : sa connexion ne touche jamais l'identité anonyme du client.
const { auth, db } = initFirebase(STAFF_APP_NAME)

const COOLDOWN_MS = 2 * 60 * 1000
const SLOW_NETWORK_MS = 10_000

const loginForm = document.getElementById('loginForm')
const emailInput = document.getElementById('email')
const passwordInput = document.getElementById('password')
const togglePassword = document.getElementById('togglePassword')
const loginError = document.getElementById('loginError')
const loginBtn = document.getElementById('loginBtn')
const staffPanel = document.getElementById('staffPanel')
const video = document.getElementById('scanVideo')
const scanBtn = document.getElementById('scanBtn')
const scanResult = document.getElementById('scanResult')
const clientName = document.getElementById('clientName')
const clientStamps = document.getElementById('clientStamps')
const cardBadge = document.getElementById('cardBadge')
const cardReward = document.getElementById('cardReward')
const stampBtn = document.getElementById('stampBtn')
const rewardBtn = document.getElementById('rewardBtn')
const staffMessage = document.getElementById('staffMessage')
const logoutBtn = document.getElementById('logoutBtn')
const clientCount = document.getElementById('clientCount')

let scanner = null
let current = null // { id, color, data, stamped } : carte scannée, couleur choisie par le client (QR), déjà tamponnée pendant ce scan

function setVisible(element, visible) {
  element.classList.toggle('hidden', !visible)
  element.classList.toggle('flex', visible)
}

function say(text, isError = false) {
  staffMessage.textContent = text
  staffMessage.classList.toggle('text-fmp-rust', isError)
  staffMessage.classList.toggle('text-fmp-sage', !isError)
}

// --- Connexion -------------------------------------------------------------

// Renvoie true / false, ou lève une erreur si la vérification est impossible (réseau, App Check).
async function isStaff(user) {
  if (!user || user.isAnonymous) return false
  return (await getDoc(doc(db, 'staff', user.uid))).exists()
}

function showStaffPanel(visible) {
  setVisible(loginForm, !visible)
  setVisible(staffPanel, visible)
  if (visible) refreshClientCount()
  else {
    resetScan()
    countSeq++
    clientCount.textContent = '…'
  }
}

// --- Nombre de cartes créées -------------------------------------------------

// Nombre de documents cards/ (cartes verte et bleue sur le même document). Ce n'est pas exactement
// le nombre de clients : une carte abandonnée (Safari / app, stockage effacé) reste comptée. Comptage côté serveur :
// 1 lecture facturée par tranche de 1 000 cartes, sans télécharger les cartes.
// Jeton de séquence : un comptage lent ne remplace jamais un résultat plus récent.
let countSeq = 0

async function refreshClientCount() {
  const seq = ++countSeq
  try {
    const snapshot = await getCountFromServer(collection(db, 'cards'))
    if (seq === countSeq) clientCount.textContent = String(snapshot.data().count)
  } catch {
    // Échec sans conséquence pour le tampon : le compteur est vidé plutôt que laissé périmé.
    if (seq === countSeq) clientCount.textContent = 'indisponible'
  }
}

onAuthStateChanged(auth, async (user) => {
  let allowed
  try {
    allowed = await isStaff(user)
  } catch {
    // Erreur technique : ne pas déconnecter un équipier légitime.
    showStaffPanel(false)
    loginError.textContent = 'Vérification du compte impossible. Vérifie la connexion puis recharge la page.'
    return
  }
  if (user && !user.isAnonymous && !allowed) {
    // Le panneau reste masqué même si la déconnexion échoue : les règles refusent tout à ce compte.
    await signOut(auth).catch(() => {})
    loginError.textContent = "Ce compte n'a pas accès à l'espace équipe."
  }
  showStaffPanel(allowed)
})

function setPasswordVisible(visible) {
  passwordInput.type = visible ? 'text' : 'password'
  togglePassword.textContent = visible ? 'Masquer' : 'Afficher'
  togglePassword.setAttribute('aria-pressed', String(visible))
}

togglePassword.addEventListener('click', () => setPasswordVisible(passwordInput.type === 'password'))
// Le navigateur peut restaurer la page telle quelle (bouton Précédent, rechargement) : jamais en clair.
window.addEventListener('pagehide', () => setPasswordVisible(false))

loginForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  // Le mot de passe ne reste jamais affiché après l'envoi du formulaire.
  setPasswordVisible(false)
  loginError.textContent = ''
  loginBtn.disabled = true
  try {
    await signInWithEmailAndPassword(auth, emailInput.value.trim(), passwordInput.value)
    passwordInput.value = ''
  } catch {
    loginError.textContent = 'Email ou mot de passe incorrect.'
  } finally {
    loginBtn.disabled = false
  }
})

logoutBtn.addEventListener('click', () =>
  signOut(auth).catch(() => say('Déconnexion impossible. Vérifie la connexion puis réessaie.', true)),
)

// --- Scan ------------------------------------------------------------------

// Chaque chargement de carte reçoit un numéro : seul le plus récent a le droit de s'afficher.
// Sinon une lecture lente (scan précédent, rafraîchissement) pourrait réafficher une autre carte.
let loadSeq = 0

function resetScan() {
  scanner?.stop()
  loadSeq++
  current = null
  setVisible(scanResult, false)
}

scanBtn.addEventListener('click', async () => {
  resetScan()
  say('')
  try {
    scanner ??= new QrScanner(video, (result) => onScan(result.data), {
      returnDetailedScanResult: true,
      preferredCamera: 'environment',
    })
    await scanner.start()
  } catch {
    say("Caméra indisponible. Autorise l'accès à la caméra puis réessaie.", true)
  }
})

async function onScan(data) {
  scanner.stop()
  const scanned = parseQrPayload(data)
  if (!scanned) {
    resetScan()
    say("Ce QR code n'est pas une carte de fidélité.", true)
    return
  }
  // Nouveau scan = recomptage : un client inscrit depuis l'ouverture de la page apparaît.
  refreshClientCount()
  try {
    await loadCard(scanned.id, scanned.color)
  } catch {
    say('Impossible de lire cette carte. Réessaie.', true)
  }
}

// Affiche la carte ; renvoie true si c'est bien elle qui est affichée à la fin de la lecture.
// stamped = un tampon vient d'être ajouté pendant ce scan : le bouton reste bloqué jusqu'au prochain scan.
async function loadCard(id, color, stamped = false) {
  const seq = ++loadSeq
  let snapshot
  try {
    snapshot = await getDoc(doc(db, 'cards', id))
  } catch (error) {
    // L'échec d'une lecture dépassée (autre carte scannée depuis) ne doit rien afficher.
    if (seq !== loadSeq) return false
    throw error
  }
  if (seq !== loadSeq) return false
  if (!snapshot.exists()) {
    current = null
    setVisible(scanResult, false)
    say('Carte introuvable.', true)
    return false
  }
  current = { id, color, data: snapshot.data(), stamped }
  renderCard()
  return true
}

function renderCard() {
  const { color, data, stamped } = current
  const { firstName, lastStamp } = data
  const stamps = stampsOf(data, color)
  scanResult.classList.toggle('card-blue', color === 'blue')
  cardBadge.textContent = CARDS[color].label
  cardReward.textContent = CARDS[color].reward
  clientName.textContent = firstName
  clientStamps.textContent = String(stamps)
  setVisible(scanResult, true)

  const full = stamps >= STAMPS_FOR_REWARD
  stampBtn.classList.toggle('hidden', full)
  // Indication seulement : le délai de 2 minutes (cartes verte et bleue confondues) est imposé par les règles Firestore.
  // Un seul tampon par scan évite en plus le double appui.
  const tooSoon = lastStamp && Date.now() - lastStamp.toMillis() < COOLDOWN_MS
  stampBtn.disabled = Boolean(stamped || tooSoon)
  rewardBtn.classList.toggle('hidden', !full)
  rewardBtn.disabled = false

  if (full) say(`${CARDS[color].label} pleine : remets « ${CARDS[color].reward} » puis valide.`)
  else if (tooSoon) say('Déjà tamponnée il y a moins de 2 minutes (cartes verte et bleue confondues).', true)
}

// --- Tampon et cadeau ------------------------------------------------------

// Modifie la carte et journalise l'événement (avec la carte concernée) dans le même batch (exigé par les règles).
async function commitCardChange(cardId, color, type, changes) {
  const cardRef = doc(db, 'cards', cardId)
  const eventRef = doc(collection(cardRef, 'history'))
  const batch = writeBatch(db)
  batch.set(eventRef, { type, card: color, at: serverTimestamp(), staffUid: auth.currentUser.uid })
  batch.update(cardRef, { ...changes, lastEventId: eventRef.id })
  await batch.commit()
}

// La carte visée est figée avant le premier await, et le scan / la déconnexion restent bloqués
// jusqu'à la fin du rafraîchissement : le résultat ne peut pas être attribué à une autre carte.
async function runAction(button, buildChanges, type, successText) {
  if (!current) return
  const { id, color, data, stamped } = current
  for (const control of [button, scanBtn, logoutBtn]) control.disabled = true
  say('Envoi en cours…')
  // Hors ligne, l'envoi reste en attente au lieu d'échouer : prévenir plutôt que laisser l'écran figé.
  const slowTimer = setTimeout(() => say('Connexion lente… ne recharge pas la page.', true), SLOW_NETWORK_MS)

  let failure = null
  try {
    await commitCardChange(id, color, type, buildChanges(data, color))
  } catch (error) {
    failure = error
  }
  clearTimeout(slowTimer)

  // Après un tampon réussi, le bouton reste bloqué : un autre tampon exige un nouveau scan.
  const refreshed = await refresh(id, color, stamped || (!failure && type === 'stamp'))
  scanBtn.disabled = false
  logoutBtn.disabled = false
  if (!refreshed) {
    // Carte non rechargée : boutons dans un état inconnu, on repart d'un nouveau scan.
    resetScan()
  }

  if (!failure) {
    say(refreshed ? successText(current) : `${successText(null)} Rescanne la carte pour la revoir.`)
    return
  }
  const reason =
    failure.code === 'permission-denied'
      ? 'Action refusée : carte déjà mise à jour ou tamponnée il y a moins de 2 minutes. Vérifie le nombre de tampons.'
      : 'Erreur réseau : rien n’a été enregistré.'
  say(refreshed ? reason : `${reason} Rescanne la carte.`, true)
}

// Recharge la carte affichée ; renvoie false si la lecture échoue.
async function refresh(id, color, stamped) {
  if (current?.id !== id || current.color !== color) return false
  try {
    return await loadCard(id, color, stamped)
  } catch {
    return false
  }
}

stampBtn.addEventListener('click', () =>
  runAction(
    stampBtn,
    // Un seul compteur change : celui de la carte choisie par le client.
    (data, color) => ({ [CARDS[color].field]: stampsOf(data, color) + 1, lastStamp: serverTimestamp() }),
    'stamp',
    (card) =>
      card
        ? `Tampon ajouté ✔ ${CARDS[card.color].label} : ${stampsOf(card.data, card.color)}/10.` +
          (stampsOf(card.data, card.color) < STAMPS_FOR_REWARD ? ' Prochain tampon possible dans 2 minutes (nouveau scan).' : '')
        : 'Tampon ajouté ✔',
  ),
)

rewardBtn.addEventListener('click', () =>
  runAction(
    rewardBtn,
    (_, color) => ({ [CARDS[color].field]: 0 }),
    'reward',
    (card) => (card ? `Cadeau remis 🎁 ${CARDS[card.color].label} repart à 0.` : 'Cadeau remis 🎁'),
  ),
)
