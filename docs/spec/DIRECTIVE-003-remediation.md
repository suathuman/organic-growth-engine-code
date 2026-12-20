# OGE — Progress Review & Remediation Directive 003

Status: accepted (2026-11-28, from the user). Adds remediation priorities; Master + Extensions 001–004 stay in force.
Implementation record: docs/devlog.md, docs/acceptance/review-2026-11-28-ext001.md, ADR-020+.

---

Preserve all existing master architecture requirements and the four permanent extensions. Do not duplicate or unnecessarily redesign existing systems.

## 1. Security and storage
Complete H2, M-2, M-3, M-7, M-8 and M-5.
Reassess C1 beyond password authentication. Verify whether an untrusted process running under the same OS user could obtain privileged database credentials. Verify migration role isolation, credential access, least privilege and RLS bypass resistance.
Investigate the actual cause of internal disk exhaustion through non-destructive diagnostics. The 167 MB cleanup did not explain the incident.
Maintain SSD-backed temporary workspaces, capacity monitoring and automatic cleanup.

## 2. Facebook AI disclosure decision
Mandatory AI disclosure must remain enabled.
However, permanent manual review of every AI-generated Facebook Reel is incompatible with the intended operational autonomy.
Develop and validate a compliant verification route using official APIs and permitted browser interfaces where available.
Conduct authorized live pilot verification. Preserve evidence of the actual disclosure, API version, Page identity and publication result.
Allow routine automatic completion only after the relevant route has been reliably validated. Retain exception-based review for missing evidence, policy changes, ambiguous results or failed disclosure verification.
Do not bypass required labels.
Distinguish ordinary own-brand promotion from paid partnerships.

## 3. Remove unnecessary operator dependency
Operator-only creative brief approval must not become a permanent bottleneck.
Implement staged risk-based autonomy using the existing Guardian architecture.
After sufficient validation, low-risk content within explicitly authorized brand, account, product, budget and publishing scopes should qualify for automatic approval through independent creative and technical verification.
Retain human review for high-risk, ambiguous and out-of-scope content.
Never weaken product truth, platform compliance or quality requirements.

## 4. Complete Ai MODA research
The current corpus coverage is insufficient.
Continue semantic analysis of the remaining text posts, all available photographs and all 59 videos.
Use multimodal analysis to associate prompts with their corresponding outputs and evaluate actual prompt adherence, camera, lighting, composition, material realism, anatomy, motion and production defects.
Maintain precise coverage records and distinguish automated analysis from independent human validation.
Extract original reusable techniques, including unsuccessful methods and their failure causes.
Do not merely classify content or accumulate prompts.

## 5. Fix Prompt Learning Lab evidence integrity
Remove caller-supplied performance scores as sufficient evidence for production promotion.
Connect learning decisions to verified generation records, independent QA, measured costs, production failure rates and genuine platform and commercial outcomes.
Require evidence lineage, benchmark comparison, uncertainty tracking, staged promotion and rollback.
Develop product fidelity and anatomy evaluation using practical Mac-compatible methods. Heavyweight models must be evaluated before installation.

## 6. Complete commercial data integration
Implement the missing Shopify webhook-to-order persistence pipeline.
Include authenticated webhooks, idempotency, store-specific credentials, order lifecycle, refunds, cancellations, currency, costs, attribution and reconciliation against authoritative Shopify records.
Commercial KPIs must derive from verified records.
Preserve the existing minimum milestone of 100 genuine paid orders per day across managed stores and repeatable million-view-scale organic reach. These are commercial objectives, not guarantees or ceilings.

## 7. Prioritize real operational validation
Continue independent implementation while external credentials are pending.
When authorized access becomes available, prioritize: Apify Actor reliability and cost benchmarks; real Chase Heaven and Facebook competitor research; timestamped viral mechanism analysis; progressive Higgsfield production benchmarks; real Instagram, Facebook, TikTok and YouTube publishing pilots; real Shopify order and attribution verification; end-to-end single-brand validation followed by controlled five-brand concurrent operation testing.
Do not prioritize increasing test counts over real capabilities.
Bundle necessary account, credential and budget decisions. Do not introduce new paid services or increase spending without authorization.

## 8. Next report
Report changes, remaining defects, evidence, actual research coverage, live versus mocked verification, eliminated operational bottlenecks, and the next highest-value steps.
Preserve all existing projects and working implementations.
The primary objective is now progressing from tested infrastructure toward genuinely autonomous, research-driven, professional-quality and commercially effective operations.
