# ADR-003 — Modüler monolit + bağımsız worker
Durum: Kabul. Tek TypeScript uygulaması (Fastify) + Python medya worker. Gereksiz mikroservis/agent çoğaltma yok. Boş klasör iskeleti açılmaz; modül gerçekten kod içerdiğinde oluşturulur (§16.3).
