# ChatApp v1.0 — Infrastructure Cost Model

## Status and limits

This is a planning model, not a vendor quote. No live cloud invoice, VPS specification, traffic profile, storage growth or region choice was available in the audited repository. All numeric examples below are explicit assumptions in USD/month and must be replaced with provider/region quotes before approval.

## Cost drivers

- API instances and background workers.
- PostgreSQL primary, storage, backups and read replicas.
- Redis memory/availability.
- Encrypted media object storage, operations and egress.
- WebSocket concurrency and bandwidth.
- LiveKit SFU compute and media egress.
- TURN relay bandwidth.
- Push delivery (FCM generally no direct per-message charge, but supporting infrastructure costs remain).
- Observability/log ingestion, retention and alerting.
- Domain, CDN, secrets management and security scanning.

## Illustrative monthly scenarios

| Scenario | Assumed active users | Media stored | Monthly egress | Illustrative total |
|---|---:|---:|---:|---:|
| Private alpha | 100 | 50 GB | 100 GB | $40–$150 |
| Small beta | 1,000 | 500 GB | 1 TB | $150–$600 |
| Early launch | 10,000 | 5 TB | 10 TB | $700–$3,000 |
| Growth | 50,000 | 25 TB | 50 TB | $3,000–$12,000+ |

These broad bands are placeholders, not estimates derived from ChatApp telemetry. Call concurrency, video resolution, TURN relay ratio and egress pricing can dominate costs; a video-heavy service can exceed these ranges materially.

## Sizing method

Monthly cost = compute + database + Redis + object storage + requests + egress + SFU/TURN + observability + backups + security services.

Collect:
- DAU/MAU and peak concurrent WebSocket sessions.
- Messages/user/day and average ciphertext size.
- Media uploads/user/day, average object size and retention.
- Call minutes/user/day, concurrent calls, video bitrate and relay ratio.
- Database rows/index growth and backup retention.
- Region, availability target and recovery objectives.

## Capacity and reliability

Start with a single-region, low-cost deployment only for private alpha. Before public launch define RPO/RTO, database restore drills, object-store lifecycle, queue backpressure, WebSocket horizontal scaling, Redis failure behavior and call SFU capacity. Avoid multi-region complexity until measured demand requires it.

## Approval required

Choose provider/region, expected user cohorts, media retention, call concurrency, availability target, budget ceiling and alert thresholds. Replace scenario bands with actual quotes and a load-test-based model before launch.
