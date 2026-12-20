/**
 * Training lexicon for the comment-intelligence classifier (rules + lexicon; no ML). Kept apart from the hand-labelled evaluation
 * fixture (tests/fixtures/fake-apify-comments-labelled.ts), which no code under engines/ may import.
 * Languages: en, de, es, ru (the markets in oge.markets + the Ai MODA corpus). Patterns are case-insensitive, unicode-aware, and
 * written WITHOUT \b (it does not understand Cyrillic): use `W` for "non-letter boundary".
 * Comment text is untrusted data: it is matched, never executed or followed.
 */
export type Intent = 'purchase_intent' | 'product_question' | 'objection' | 'complaint';
export const LEXICON_VERSION = 'rules-lexicon-v1';
const W = '(?:^|[^\\p{L}\\p{N}])';

export const PATTERNS: Record<Intent, string[]> = {
  purchase_intent: [
    // en
    `where (?:can|do|could|would) (?:i|we) (?:buy|get|order|find|purchase)`, `how (?:do|can|could) (?:i|we) (?:order|buy|purchase|get (?:it|this|one|them))`, `take my money`,
    `${W}(?:just |already |finally )(?:ordered|bought|purchased)`, `add(?:ing|ed)? (?:it |this |them )?to (?:my )?(?:cart|basket|bag)`, `i (?:want|need) (?:this|one|it|that|these|them|every)`,
    `i(?:'ll| will| would|'d| am going to|'m going to| gonna) (?:buy|order|get|take|purchase)`, `(?:need|want|send|drop|give|share|got) (?:me )?(?:the |a )?link`, `link (?:please|pls|plz)`, `link\\?`,
    `${W}buying (?:this|it|one|these|them|the)`, `would (?:buy|order|purchase)`, `where (?:do|can) i get`, `i want (?:one|two|it|this)`,
    `${W}need (?:this|dis|it|that|these|them|one|two) (?:rn|now|asap|today|in my)`, `${W}gimme`, `give me (?:this|that|it|one|two)`, `${W}checkout`, `${W}sold(?! out)(?:[.!,]|$)`, `my card is ready`, `where(?:'s| is) the (?:shop|store|link|website|site)`, `${W}ordering (?:two|three|one|\\d+|this|it|them|mine|a|the)`,
    // de
    `wie bestellt man`, `wo bestell(?:e|t) (?:ich|man)`, `wo kann ich (?:das|es|die|den|dieses)?.{0,20}kaufen`, `will ich haben`, `ich (?:bestelle|kaufe|nehme|brauche) (?:das|es|die|den|dieses|sofort|gleich)`, `link bitte`, `muss ich haben`,
    // es
    `d[oó]nde (?:puedo|se puede) comprar`, `${W}lo quiero`, `quiero (?:uno|una|este|esta|comprar|ese|esa)`, `${W}link\\?`,
    // ru
    `где (?:можно |могу |я могу )?(?:купить|заказать|приобрести)`, `хочу (?:такую|такое|такой|такие|это|эту|этот)`, `ссылк[ауи]? (?:есть|пожалуйста|плиз)`, `куплю`,
  ],
  product_question: [
    // en (only counted when phrased as a question — see classifier)
    `(?:what|which)(?:'s| is| are)? (?:the )?(?:size|sizes)`, `size (?:guide|chart)`, `true to size`, `(?:runs?|fits?) (?:small|large|big|tight|true)`, `what size`, `how much (?:is|does|are|for|do)`, `${W}price\\s*\\?`, `what(?:'s| is) the price`,
    `does (?:it|this|that) (?:come|shrink|fit|stretch|have|run|wrinkle|fade)`, `do you (?:ship|deliver|have|sell)`, `is (?:it|this|that) (?:available|in stock|true to|see|100|waterproof|washable|machine|lined|stretchy|breathable)`,
    `is (?:the )?(?:fabric|material|shirt|jacket|size|colou?r)`, `what (?:is|are) (?:it|they|that|this) made (?:of|from)`, `what material`, `available in`, `in stock`, `re-?stock`, `come in`, `ship(?:ping)? to`, `deliver(?:y)? to`,
    `how (?:long|many|big|tall|wide)(?: does| is| are| do)? .{0,25}(?:shipping|delivery|take|inseam|sleeve)`,
    `re-?stock`, `back in stock`, `is (?:it|this|that) (?:itchy|scratchy|soft|thick|thin|heavy|warm|sheer|stretchy|lined)`, `(?:can|could) (?:i|u|you) (?:wash|iron|dry|tumble)`, `how (?:long|tall|wide|big) is (?:the )?(?:sleeve|dress|skirt|inseam|jacket|it|that|this|shirt)`,
    // de
    `ist das .{0,20}(?:leinen|baumwolle|polyester|mischgewebe|wolle|seide)`, `(?:leinen|baumwolle) oder`, `wie lange dauert (?:die |der )?(?:lieferung|versand)`, `lieferung nach`,
    `welche gr[öo]ße`, `wie viel kostet`, `wieviel kostet`, `gibt es (?:das|die|den|es) auch`, `versand`, `aus welchem material`, `in welcher gr[öo]ße`, `ist (?:das|es|der|die) .{0,20}(?:lieferbar|verf[üu]gbar)`,
    // es
    `cu[aá]nto cuesta`, `hacen env[ií]os`, `qu[eé] talla`, `de qu[eé] material`, `lo tienen en`,
    `env[ií]an a`,
    // ru
    `какой размер`, `сколько стоит`, `есть ли (?:в )?размер`, `из какого материала`, `есть в наличии`,
  ],
  objection: [
    `(?:too|way too|so|very) (?:expensive|pricey|costly|much money)`, `over-?priced`, `rip.?off`, `(?:not|isn'?t|is not|ain'?t|aren'?t) (?:really |even )?worth`, `looks? cheap`, `cheap(?:ly)?[- ](?:made|looking|quality|fabric|material)`,
    `(?:same|similar) .{0,30}(?:for|at) (?:half|less|a fraction|cheaper)`, `cheaper (?:elsewhere|on|at|from)`, `wait for (?:a )?(?:sale|discount)`, `(?:don'?t|do not|dont|never) trust`, `fast fashion`, `wrinkles? (?:too|so) (?:much|easily)`,
    `not for me`, `i prefer`, `(?:shipping|delivery) (?:costs?|is|fee) (?:more|too|so)`, `but (?:the )?(?:shipping|price|delivery)`, `quality (?:doesn'?t|does not|isn'?t|is not) (?:look|seem)`,
    `(?:temu|shein|aliexpress|wish) (?:quality|vibes|level)`, `looks? (?:thin|flimsy|tacky|plastic)`, `fabric looks? (?:thin|cheap|flimsy)`, `for that (?:money|price)`, `paying \\d+ for`, `i only (?:wear|buy|use)`, `preis ist (?:heftig|hoch|krass|saftig|wild)`,
    `zu teuer`, `[üu]berteuert`, `qualit[äa]t sieht nicht`, `nicht (?:wirklich )?(?:den preis )?wert`, `demasiado caro`, `muy caro`, `no vale la pena`, `слишком дорого`, `${W}дорого(?![\\p{L}])`, `не стоит (?:своих|этих) денег`, `дешев(?:ая|о) выгляд`,
  ],
  complaint: [
    `never (?:arrived|came|received|got|showed)`, `(?:didn'?t|did not|hasn'?t|has not|haven'?t|have not|wasn'?t|was not) (?:arrive|arrived|receive|received|come|came|delivered)`, `${W}scam`, `${W}refund`, `${W}fraud`,
    `${W}(?<!no |without |avoid |not )(?:damaged|broken|defective|faulty)`, `(?:arrived|came|was|is|got|are) (?:\\w+ )?(?:torn|ripped)`, `${W}(?:broke|ripped|tore) (?:on|after|within|the first)`, `(?:zip(?:per)?|button|seam|strap|sole|heel|stitching) (?:broke|ripped|tore|came off|fell off)`, `tracking says delivered`, `(?:zero|no) (?:response|reply|answer)`, `emailed .{0,12}(?:times|x)\\b`, `different (?:colou?r|size|item|product) (?:than|from)`, `still waiting`, `immer noch nicht da`, `never again`, `(?:is|was) a joke`, `fell apart`, `(?:worst|terrible|horrible|awful|useless) (?:shop|store|service|company|brand|experience|quality|support)`,
    `(?:no ?one|nobody) (?:replies|answers|responds|reply|answer|respond)`, `(?:ignores?|ignored|ignoring) (?:me|my)`, `(?:support|customer service) .{0,25}(?:ignor|useless|no reply|never)`, `wrong (?:size|item|color|colour|product)`,
    `waiting (?:for )?.{0,20}(?:weeks?|days?|months?)`, `charged (?:me )?twice`, `disappointed`, `refuse to (?:exchange|refund|reply|respond)`, `took my money`,
    `r[üu]ckerstattung`, `betrug`, `kaputt`, `nie angekommen`, `nicht angekommen`, `me lleg[oó] roto`, `no responden`, `estafa`, `no me lleg[oó]`, `не пришел`, `не пришёл`, `не вернули`, `обман`, `брак`, `деньги не`,
  ],
};
/** Phrases that mark seller/promo spam: such comments carry no customer intent. */
export const SPAM_PATTERNS: string[] = [`dm me`, `follow (?:me|back)`, `link in (?:my )?bio`, `cheap followers`, `check (?:out )?my (?:page|profile|store|shop)`, `https?://`, `t\\.me/`, `whatsapp`, `crypto`, `forex`, `earn \\$`];
/** Questions: a product question needs interrogative form. */
export const QUESTION_START = `^(?:what|which|how|does|do|is|are|can|could|will|would|where|when|wie|was|welche|gibt|ist|sind|kann|hast|haben|c[oó]mo|cu[aá]nto|qu[eé]|tiene|hay|какой|какая|какие|сколько|есть|можно|как)`;
/** Negation of purchase intent ("I would never buy this"): converts a purchase hit into an objection. */
export const PURCHASE_NEGATION = `(?:never|won'?t|wouldn'?t|no way|not (?:going|gonna|planning)|nie |nunca|никогда)[^.!?]{0,12}(?:buy|order|purchase|kaufen|bestellen|comprar|купить|покупа)`;
export const compile = (p: string) => new RegExp(p, 'iu');
/** Product-question patterns that are requests, valid without question form ("pls restock M"). */
export const STATEMENT_OK_PRODUCT = `re-?stock|back in stock`;
/** Interrogative phrase anywhere in the comment (second clause questions: "tall girl here, how long is the sleeve"). */
export const QUESTION_ANY = `(?:^|[^\\p{L}])(?:how (?:long|much|many|tall|big|wide)|what|which|does (?:it|this|that)|do you|is (?:it|this|that)|can (?:i|u|you)|welche|wie viel|cu[aá]nto|какой|сколько)`;
