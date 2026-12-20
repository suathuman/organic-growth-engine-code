/** Deterministic reply templates (trusted code). Placeholders are filled ONLY from the verified fact set. Languages: en de es fr tr ru. */
export type TemplateKind = 'price' | 'availability_yes' | 'availability_no' | 'availability_preorder' | 'shipping_yes' | 'shipping_no' | 'shipping_note' | 'purchase_link' | 'purchase_profile' | 'private_link' | 'faq' | 'criticism_ack';
export const TEMPLATE_LANGS = ['en', 'de', 'es', 'fr', 'tr', 'ru'] as const;
export type TplLang = (typeof TEMPLATE_LANGS)[number];
export const isTplLang = (l: string): l is TplLang => (TEMPLATE_LANGS as readonly string[]).includes(l);

export const T: Record<TplLang, Record<TemplateKind, string[]>> = {
  en: {
    price: ['{{product}} is {{price}}.', 'Right now {{product}} costs {{price}}.'],
    availability_yes: ['Yes, {{product}} is currently available.', 'Good news: {{product}} is currently in stock.'],
    availability_no: ['{{product}} is currently out of stock, sorry about that.'], availability_preorder: ['{{product}} is currently available for pre-order.'],
    shipping_yes: ['Yes, we ship to {{country}}.', 'We do ship to {{country}}.'], shipping_no: ['Unfortunately we do not ship to {{country}} at the moment.'], shipping_note: ['{{shipping}}'],
    purchase_link: ['Here you go: {{link}}', 'You can get {{product}} here: {{link}}'], purchase_profile: ['You can find {{product}} through the link in our profile.', 'Thanks for your interest! {{product}} is linked in our profile.'],
    private_link: ['Hi! Here is the link to {{product}}: {{link}}'], faq: ['{{faq}}'], criticism_ack: ['Thank you for the honest feedback. We have passed it on to the team.'],
  },
  de: {
    price: ['{{product}} kostet {{price}}.', 'Aktuell kostet {{product}} {{price}}.'],
    availability_yes: ['Ja, {{product}} ist aktuell verfügbar.', 'Gute Nachricht: {{product}} ist aktuell auf Lager.'],
    availability_no: ['{{product}} ist aktuell leider nicht verfügbar.'], availability_preorder: ['{{product}} ist aktuell vorbestellbar.'],
    shipping_yes: ['Ja, wir liefern nach {{country}}.', 'Wir versenden nach {{country}}.'], shipping_no: ['Nach {{country}} liefern wir aktuell leider nicht.'], shipping_note: ['{{shipping}}'],
    purchase_link: ['Hier entlang: {{link}}', '{{product}} findest du hier: {{link}}'], purchase_profile: ['{{product}} findest du über den Link in unserem Profil.', 'Danke für dein Interesse! {{product}} ist in unserem Profil verlinkt.'],
    private_link: ['Hallo! Hier ist der Link zu {{product}}: {{link}}'], faq: ['{{faq}}'], criticism_ack: ['Danke für dein ehrliches Feedback. Wir haben es an das Team weitergegeben.'],
  },
  es: {
    price: ['{{product}} cuesta {{price}}.', 'Ahora mismo {{product}} cuesta {{price}}.'],
    availability_yes: ['Sí, {{product}} está disponible ahora mismo.'], availability_no: ['{{product}} no está disponible por ahora, lo sentimos.'], availability_preorder: ['{{product}} está disponible en preventa.'],
    shipping_yes: ['Sí, hacemos envíos a {{country}}.'], shipping_no: ['Por ahora no hacemos envíos a {{country}}.'], shipping_note: ['{{shipping}}'],
    purchase_link: ['Aquí lo tienes: {{link}}'], purchase_profile: ['Puedes encontrar {{product}} en el enlace de nuestro perfil.'], private_link: ['¡Hola! Aquí tienes el enlace de {{product}}: {{link}}'], faq: ['{{faq}}'], criticism_ack: ['Gracias por tu opinión sincera. La hemos compartido con el equipo.'],
  },
  fr: {
    price: ['{{product}} coûte {{price}}.', 'Actuellement, {{product}} est à {{price}}.'],
    availability_yes: ['Oui, {{product}} est actuellement disponible.'], availability_no: ['{{product}} est actuellement indisponible, désolé.'], availability_preorder: ['{{product}} est disponible en précommande.'],
    shipping_yes: ['Oui, nous livrons en {{country}}.'], shipping_no: ['Nous ne livrons pas encore en {{country}}.'], shipping_note: ['{{shipping}}'],
    purchase_link: ['Voici le lien : {{link}}'], purchase_profile: ['Vous trouverez {{product}} via le lien dans notre profil.'], private_link: ['Bonjour ! Voici le lien vers {{product}} : {{link}}'], faq: ['{{faq}}'], criticism_ack: ['Merci pour votre retour sincère. Nous l’avons transmis à l’équipe.'],
  },
  tr: {
    price: ['{{product}} fiyatı {{price}}.'], availability_yes: ['Evet, {{product}} şu anda mevcut.'], availability_no: ['{{product}} şu anda stokta yok, üzgünüz.'], availability_preorder: ['{{product}} ön sipariş ile mevcut.'],
    shipping_yes: ['Evet, {{country}} adresine gönderim yapıyoruz.'], shipping_no: ['Şu anda {{country}} adresine gönderim yapmıyoruz.'], shipping_note: ['{{shipping}}'],
    purchase_link: ['Buyurun: {{link}}'], purchase_profile: ['{{product}} ürününe profilimizdeki bağlantıdan ulaşabilirsiniz.'], private_link: ['Merhaba! {{product}} bağlantısı: {{link}}'], faq: ['{{faq}}'], criticism_ack: ['Dürüst geri bildirimin için teşekkürler. Ekibe ilettik.'],
  },
  ru: {
    price: ['{{product}} стоит {{price}}.'], availability_yes: ['Да, {{product}} сейчас в наличии.'], availability_no: ['{{product}} сейчас нет в наличии, приносим извинения.'], availability_preorder: ['{{product}} доступен по предзаказу.'],
    shipping_yes: ['Да, мы доставляем в {{country}}.'], shipping_no: ['В {{country}} мы пока не доставляем.'], shipping_note: ['{{shipping}}'],
    purchase_link: ['Вот ссылка: {{link}}'], purchase_profile: ['{{product}} можно найти по ссылке в нашем профиле.'], private_link: ['Здравствуйте! Ссылка на {{product}}: {{link}}'], faq: ['{{faq}}'], criticism_ack: ['Спасибо за честный отзыв. Мы передали его команде.'],
  },
};
export function pickTemplate(lang: TplLang, kind: TemplateKind, seed: string): string {
  const list = T[lang][kind]; let h = 0; for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return list[h % list.length]!;
}
export const PLACEHOLDER = /\{\{\s*([a-z_]+)\s*\}\}/g;

/**
 * Automated-messaging disclosure + the path to a human (Meta messaging policy: disclose automation where the law requires it — California and
 * Germany named — and recommended everywhere; an escalation path to a human agent is required; EU AI Act Art. 50 chatbot transparency).
 * Appended deterministically to EVERY automated DM (first private reply and follow-ups), whatever phrased the rest (template or LLM).
 * The uppercase words are the reply keywords the inbound handler understands (dm.ts): HUMAN_WORDS / STOP.
 */
export const DM_DISCLOSURE: Record<TplLang, string> = {
  en: 'Auto-reply. Reply HUMAN to reach a person, STOP to opt out.',
  de: 'Automatische Antwort. Schreib MENSCH für eine echte Person, STOP zum Abmelden.',
  es: 'Respuesta automática. Escribe HUMANO para hablar con una persona, STOP para darte de baja.',
  fr: 'Réponse automatique. Écris HUMAIN pour parler à une personne, STOP pour ne plus recevoir de messages.',
  tr: 'Otomatik yanıt. Bir kişiye ulaşmak için İNSAN, çıkmak için STOP yazın.',
  ru: 'Автоматический ответ. Напишите ЧЕЛОВЕК, чтобы связаться с человеком, или STOP, чтобы отписаться.',
};
/** Used while inbound DM handling (messaging_enabled) is OFF for the account: no reply keywords are promised that nothing would act on —
 *  a person reads the inbox (the human path) and honours a STOP by hand. */
export const DM_DISCLOSURE_BASIC: Record<TplLang, string> = {
  en: 'Auto-reply. A real person reads your replies.',
  de: 'Automatische Antwort. Deine Antworten liest ein echter Mensch.',
  es: 'Respuesta automática. Una persona real lee tus respuestas.',
  fr: 'Réponse automatique. Une vraie personne lit vos réponses.',
  tr: 'Otomatik yanıt. Yanıtlarını gerçek bir kişi okur.',
  ru: 'Автоматический ответ. Ваши ответы читает живой человек.',
};
export const withDisclosure = (text: string, lang: TplLang, o: { keywords?: boolean } = {}): string => {
  const d = (o.keywords === false ? DM_DISCLOSURE_BASIC : DM_DISCLOSURE)[lang];
  return text.includes(d) ? text : `${text.trim()}\n${d}`;
};
export function render(tpl: string, values: Record<string, string>): { text: string; missing: string[] } {
  const missing: string[] = [];
  const text = tpl.replace(PLACEHOLDER, (_m, k: string) => { if (k in values) return values[k]!; missing.push(k); return ''; });
  return { text: text.replace(/\s+/g, ' ').trim(), missing };
}
