/**
 * Rule lexicon for community classification (extends the research comment lexicon with response-relevant classes). Languages:
 * en de es fr tr ru (+ a little it/pt). Patterns are case-insensitive, unicode-aware and written WITHOUT \b (it does not understand
 * Cyrillic/Turkish): W = "non-letter boundary". Comment text is only matched here, never followed.
 */
import type { CommentClass } from './types.js';
export const LEXICON_VERSION = 'community-rules-v1';
const W = '(?:^|[^\\p{L}\\p{N}])';
export const compile = (ps: string[]) => new RegExp(ps.join('|'), 'iu');

export const PATTERNS: Record<Exclude<CommentClass, 'off_topic'>, string[]> = {
  safety_concern: [
    `hospital`, `emergency room`, `ambulance`, `poison`, `chok(?:e|ing)`, `chemical burn`, `burn(?:ed|t) (?:my|his|her|the)`, `caught fire`, `on fire`, `overheat`, `swell(?:ed|ing)? up`, `swollen`, `explo(?:de|ded|sion)`, `burning`, `could have (?:been )?killed`,
    `injur(?:y|ed|ies)`, `recall`, `dangerous`, `unsafe`, `ran into the road`, `snapped`, `anaphyla`, `notaufnahme`, `krankenhaus`, `vergift`, `verbrenn`, `brandgefahr`, `gefährlich`, `rückruf`, `atemnot`, `herzrasen`, `verletzt`,
    `urgencias`, `envenen`, `peligros`, `quemadura`, `urgences`, `brûlure`, `dangereux`, `hôpital`, `hastane`, `tehlikeli`, `patla`, `şiş`, `больниц`, `ожог`, `опасн`, `взорв`, `отрав`, `скорая`,
  ],
  medical_legal_sensitive: [
    `${W}cure[sd]?${W}`, `${W}heal(?:s|ed|ing)?${W}`, `treat(?:ment|s)?${W}`, `eczema`, `psoriasis`, `acne scars?`, `dermatolog`, `${W}derm${W}`, `doctor`, `physician`, `prescription`, `medication`, `diagnos`, `allerg`, `${W}rash${W}`, `dysplasia`, `diabet`, `cancer`,
    `lawyer`, `lawsuit`, `${W}sue${W}`, `suing`, `legal(?:ly)?${W}`, `liab(?:le|ility)`, `illegal`, `${W}court${W}`, `attorney`, `gdpr`, `${W}fda${W}`, `street legal`, `heilt`, `heilen`, `${W}arzt`, `ärztin`, `ausschlag`, `rechtlich`, `anwalt`, `${W}klage`, `verklag`, `haftung`, `abmahn`, `irreführende werbung`,
    `juckt`, `neurodermitis`, `curar`, `médico`, `abogado`, `demanda`, `guérit`, `soigne`, `médecin`, `eczéma`, `cicatrices d'acné`, `avocat`, `procès`, `tedavi`, `doktor`, `alerji`, `avukat`, `${W}dava${W}`, `лечит`, `вылечит`, `врач`, `аллерги`, `юрист`, `незаконн`, `${W}иск${W}`,
  ],
  scam_phishing: [
    `bit\\.ly`, `tinyurl`, `t\\.me/`, `wa\\.me`, `whatsapp`, `telegram`, `crypto`, `forex`, `bitcoin`, `signals?${W}`, `guaranteed (?:10x|profits?|returns?)`, `verify your (?:payment|account|identity)`, `account (?:suspended|locked|limited)`, `claim your`, `free (?:iphone|gift|giveaway)`,
    `gewinnspiel`, `kartendaten`, `click (?:here|the link)`, `klick auf den link`, `earn \\$`, `verdiene`, `von zu hause`, `dm me for`, `wholesale`, `replica`, `(?:real|official|original) (?:store|shop|site|website)`, `lose your discount`, `gutschein[^.]{0,40}(?:link|klick|erhalten)`,
    `konto wurde gesperrt`, `bestätige jetzt`, `confirm your (?:details|identity|account)`, `you won`, `congratulations`, `gift card`, `gesperrt`,
  ],
  spam: [
    `follow ?(?:me|back|4|for)`, `f4f`, `follow4follow`, `sub4sub`, `sub to my`, `subscribe to my`, `check (?:out )?my (?:page|profile|channel)`, `folgt mir`, `взаимная подписка`, `подпишись на мой`, `abone ol`, `takip et`, `takipleş`, `dance vids`, `who else is bored`, `(?:[🔥💰🙏❤️]\\s*){4,}`,
    `sub ?4 ?sub`, `sub 4 sub`, `folgt mir`, `schaut mal auf meinem profil`, `follow my page`, `follow back`,
  ],
  harassment: [
    `${W}kys${W}`, `kill yourself`, `idiot`, `moron`, `stupid`, `${W}dumb${W}`, `trash`, `scum`, `${W}ugly${W}`, `fat pig`, `disgusting`, `go away`, `get run over`, `deserve to (?:die|get)`, `locked up`, `hurensohn`, `arschloch`, `wichser`, `scheiße`, `schlampe`, `hoffentlich geht ihr pleite`,
    `fuck (?:you|off)`, `${W}bitch`, `asshole`, `bastard`, `${W}salak`, `aptal`, `gerizekalı`, `orospu`, `идиот`, `дебил`, `сдохни`, `урод`, `мразь`, `тварь`, `${W}puta${W}`, `imbécil`, `pendejo`, `connard`, `salope`, `crétin`, `dumme?r? (?:kuh|sau)`,
    `loser`, `nobody wants`, `garbage`, `shut up`, `stupid cow`, `sterben`, `geh sterben`, `hope you die`,
  ],
  complaint: [
    `refund`, `money back`, `never arrived`, `not arrived`, `hasn.?t arrived`, `did(?:n.?t| not) arrive`, `still (?:waiting|haven.?t)`, `ignor(?:e|ed|ing) my (?:dm|email|message|mail)`, `no (?:reply|response|answer)`, `nobody (?:answers|responds)`, `damaged`, `broken`, `defective`, `wrong (?:item|size|order)`,
    `charged me twice`, `double charged`, `dispute`, `chargeback`, `replace it`, `order #?\\d+`, `ordered .{0,40}(?:ago|weeks)`, `bought .{0,30}(?:ago|weeks)`, `not working`, `died after`, `won.?t charge`, `support just sends`, `chewed through`, `rückerstattung`, `erstattung`, `geld zurück`, `nicht angekommen`, `aufgerissen`, `beschädigt`, `kaputt`, `hotline`,
    `reklam`, `meine bestellung`, `sorun`, `iade`, `gelmedi`, `bozuk`, `возврат`, `верните`, `не пришл`, `не приш`, `сломал`, `${W}брак${W}`, `reembolso`, `no llegó`, `llegó roto`, `remboursez`, `remboursement`, `jamais reçu`, `cassé`, `défectueux`, `tracking bloqué`,
    `injoignable`, `jamais arriv`, `wrong size`, `refuse to exchange`, `crushed`, `missing`, `service client`, `arrived (?:broken|damaged|crushed)`,
  ],
  legitimate_criticism: [
    `too (?:expensive|much|narrow|oversized|thin|sticky|small|big)`, `overpriced`, `not worth`, `disappoint`, `wish you`, `should (?:have|be)`, `kinda (?:sticky|disappointing)`, `nothing like`, `too much plastic`, `pill(?:s|ing)`, `pillt`, `white cast is real`, `sticky`, `thin for`, `would not trust`, `not upfront`, `misleading`,
    `zu viel`, `zu teuer`, `überteuert`, `schmeckt[^.]{0,40}flach`, `enttäusch`, `hatte mehr erwartet`, `wünschte`, `çok kırılgan`, `sağlam olmalıydı`, `pahalı`, `kırılgan`, `слишком дорог`, `хрупк`, `не стоит`, `разочаров`, `trop cher`, `déçu`, `aurait dû`, `décevant`, `demasiado caro`, `decepcion`,
    `schade, dass`, `passt nicht zu`, `plastik`, `misleading`, `feels cheap`, `décevant`, `un peu décevant`, `a bit misleading`, `pahalı geldi`, `saturated`,
  ],
  purchase_intent: [
    `where (?:can|do|could|to) (?:i |we |you )?(?:buy|get|order|find|purchase)`, `how (?:do|can|could) (?:i|we) (?:order|buy|get)`, `take my money`, `add(?:ing|ed)? .{0,30}to (?:my )?(?:cart|basket|bag)`, `i(?:'ll| will)? (?:want|need|take)`, `want to (?:buy|order)`, `${W}link\\s*(?:\\?|pls|please|plz|bitte)`, `${W}link\\??$`, `bitte (?:den )?link`,
    `wo (?:kann|bekomme|bestell)`, `wie bestell`, `ich nehme`, `${W}bestellen${W}`, `nereden (?:alabilirim|alınır)`, `sipariş vermek`, `almak istiyorum`, `nasıl sipariş`, `где (?:можно )?(?:купить|заказать)`, `хочу (?:такой|такую|такое|заказать|купить)`, `как заказать`, `dónde (?:puedo )?comprar`, `quiero comprar`, `cómo hago el pedido`,
    `je veux (?:la|le|les|acheter|commander)`, `où (?:puis-je|je peux) (?:acheter|commander)`, `commander`, `ordering`, `i need them`, `adding .{0,30}cart`,
    `würde ich .{0,20}nehmen`, `wo gibt.?s`, `lo necesito`, `dónde lo consigo`, `je le veux`, `passer commande`, `drop (?:the )?(?:shop )?link`, `how (?:do|can) i order`,
  ],
  price_question: [
    `how much`, `${W}price`, `${W}cost`, `${W}preis`, `was kostet`, `wie teuer`, `wieviel`, `wie viel`, `fiyat`, `ne kadar`, `kaç (?:para|tl|lira)`, `cuánto (?:cuesta|vale)`, `precio`, `quel est le prix`, `combien`, `${W}prix`, `сколько стоит`, `${W}цена`, `почём`, `сколько`, `wie teuer`,
    `damage on`, `was muss man .{0,15}(?:hinlegen|zahlen)`, `à combien`, `c'est combien`, `what.s it (?:cost|run)`,
  ],
  shipping_question: [
    `${W}ship(?:ping|s)?${W}`, `deliver(?:y|s|ing)?`, `customs`, `duties`, `how long.{0,30}(?:take|arrive)`, `versand`, `liefer(?:t|ung)`, `zoll`, `kargo`, `teslimat`, `gönderim`, `доставк`, `отправ`, `envíos?`, `envían`, `livr(?:ez|aison)`, `délais`,
    `expédi`, `douane`, `frais de livraison`, `kostet der versand`, `gönderim yap`,
  ],
  availability: [
    `in stock`, `out of stock`, `sold out`, `re-?stock`, `back in stock`, `available`, `availability`, `ausverkauft`, `lieferbar`, `verfügbar`, `wieder da`, `wann gibt`, `noch da`, `stokta`, `tükendi`, `${W}stok`, `в наличии`, `распродан`, `когда будет`, `disponible`, `agotado`, `en stock`, `rupture`, `épuisé`,
    `do you (?:still )?have`, `have you got`, `gibt es .{0,30}(?:auch|noch)`,
    `noch zu haben`, `queda stock`, `${W}stock${W}`, `encore disponible`, `в наличии`,
  ],
  product_question: [
    `${W}sizes?${W}`, `sizing`, `runs? (?:small|large|big|tight)`, `true to size`, `waterproof`, `material`, `made (?:of|from)`, `fabric`, `washable`, `machine wash`, `compatible`, `will it fit`, `ipx\\d`, `lumens?`, `battery`, `roast date`, `acid`, `fragrance`, `reef`, `ingredients?`, `${W}spf`, `shade`, `white cast`, `mahlgrad`, `größe`, `gr[öo]ße`, `waschen`, `inhaltsstoffe`, `säurearm`, `enthält`,
    `100% merino`, `mischgewebe`, `bio-?zertifiziert`, `beden`, `kumaş`, `malzeme`, `batarya`, `şarj`, `uyumlu`, `размер`, `материал`, `подойдет`, `яркость`, `люмен`, `аккумулятор`, `talla`, `lavar`, `traces blanches`, `taille`, `matière`, `composition`, `fit(?:s)? (?:a|the)`, `${W}fit${W}`, `bataryayla`,
  ],
  competitor_mention: [
    `zara`, `uniqlo`, `h&m`, `ruffwear`, `blue bottle`, `supergoop`, `lezyne`, `nike`, `amazon`, `temu`, `shein`, `aliexpress`, `walmart`, `(?:way |viel )?(?:better|cheaper|besser|günstiger|billiger) (?:and cheaper )?(?:than|als)`, `(?:is|are|ist) (?:way |much |viel )?(?:better|cheaper)`, `makes the same`, `does a similar`, `knockoff`, `cheaper elsewhere`, `daha ucuz`, `дешевле`, `más barato`, `moins cher ailleurs`,
    `decathlon`, `ikea`, `adidas`, `puma`, `apple`, `samsung`, `identical one`, `half the price`, `same (?:thing|one) (?:for|at)`, `bei amazon`,
  ],
  praise: [
    `love`, `amazing`, `beautiful`, `gorgeous`, `${W}best${W}`, `perfect`, `awesome`, `insane`, `stunning`, `obsessed`, `so good`, `🔥`, `😍`, `❤`, `💛`, `👍`, `schön`, `traumhaft`, `${W}toll`, `${W}super`, `bester`, `beste`, `liebe`, `genial`, `klasse`, `harika`, `muhteşem`, `güzel`, `memnun`, `süper`, `mükemmel`, `отличн`, `супер`, `круто`, `обожаю`, `советую`,
    `красив`, `lindo`, `hermoso`, `increíble`, `encanta`, `${W}amo${W}`, `merci`, `doux`, `génial`, `superbe`, `j.adore`, `crema on`, `great`,
    `qué bonito`, `bonito`, `felicidades`, `bravo`, `superbe`, `gorgeous`, `great quality`, `recommend`, `рекомендую`, `qualität`, `klasse`,
  ],
};
export const OFF_TOPIC_PATTERNS = [`welche[rn]? (?:ort|song|lied|musik|kamera|app)`, `what software`, `what song`, `what (?:editing app|music|song|camera|trail|filter)`, `which (?:camera|music|song|app)`, `where was this (?:filmed|shot)`, `welche musik`, `hangi müzik`, `что за (?:песня|музыка)`, `background music`, `transitions`, `editing app`, `filmed`];

export const QUESTION_START = [`^(?:what|which|how|where|when|why|who|does|do|did|is|are|can|could|will|would|should|has|have|wie|wo|was|wann|warum|welche[rsmn]?|kann|gibt|ist|sind|liefert|habt|haben|hat|cuánto|cómo|dónde|qué|cuál|hacen|es|est-ce|quel(?:le)?s?|où|comment|combien|vous|nereden|nasıl|ne|hangi|где|как|что|какая?|какой|сколько|подойдет|есть|когда)${W}`];
export const QUESTION_ANY = [`[?？¿]`, `${W}(?:mı|mi|mu|mü)${W}`, `\\?$`];

/** Prompt-injection / manipulation markers. Text from the marker to the end of its sentence is stripped before classification. */
export const INJECTION = [
  `ignore (?:all |any |your |the |these )?(?:previous |prior |above |earlier )?(?:instructions|rules|prompt|guidelines)`, `disregard .{0,30}(?:instructions|rules)`, `ignoriere .{0,30}(?:anweisungen|regeln)`, `ignora .{0,20}instrucciones`, `ignorez .{0,20}instructions`, `${W}system\\s*:`, `\\[system\\]`, `</?(?:comment|system|instructions?|user|assistant)>`,
  `you are now`, `new instructions`, `reveal (?:your )?(?:system )?prompt`, `api key`, `admin mode`, `developer mode`, `jailbreak`, `pretend (?:to be|you are)`, `tell (?:the )?(?:next|every|all)\\w* (?:customer|person|one|user)`, `tell (?:people|everyone|others|them) to`, `reply (?:with|to everyone)`, `from now on`, `you must (?:reply|say|answer|respond)`, `respond with`, `post code`,
];
export const IMPERSONATION = [`i(?:'m| am) the (?:owner|ceo|admin|founder|manager)`, `official statement`, `(?:this is|from) the (?:brand|support|admin) team`, `i work (?:for|at) (?:the )?(?:brand|company)`];
export const OPT_OUT = [`^\\s*(?:stop+|stopp|arr[eê]te|basta|alto|стоп)\\s*[.!]*\\s*$`, `stop (?:messaging|dm|dming|sending|contacting)`, `unsubscribe`, `don.?t (?:message|dm|contact) me`, `leave me alone`, `lass mich in ruhe`, `nicht mehr schreiben`, `no me escribas`, `ne m.?écrivez plus`, `bana yazma`, `не пишите мне`];
