# Seats

Seats is an early-stage volunteer ride-coordination application for trusted communities such as church congregations, Scout troops, youth sports teams, and similar groups.

It will help community members coordinate offers and requests for activity-related rides. It is not a public ride-hailing marketplace and does not make claims about screening, insurance, supervision, or transportation safety.

## Repository model

This is the editable private source tree. A separately generated public projection lives beside it in `..\Seats\`; do not edit that directory. The private workspace's `ARCHITECTURE.md` records the initial safety, privacy, and publication boundaries.

## Current stage

Updated 21 Nov 2026. The stack is selected (Fastify API, pg-boss worker, React web, PostgreSQL 17; pins in `infra/local/TOOLCHAIN.md`) and most features exist as source with component tests. The product has not yet been run end to end. Current goal and work packages: `../AGENTS.md` and `../docs/WORK-PACKAGES.md`.
