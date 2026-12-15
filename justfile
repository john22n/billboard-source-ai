default:
    @just --list

# Show GitHub staging and main revisions, CI and production schema status.
status:
    @node scripts/release.mjs status

# Check whether current main can be built without starting a deployment.
check-prod:
    @node scripts/release.mjs check-prod

# Follow the GitHub schema check and wait for approval only if needed.
migrate-prod:
    @node scripts/release.mjs migrate-prod

# Build a clean copy of verified main without assigning production domains.
build-prod:
    @node scripts/release.mjs build-prod

# Verify and confirm one staged production deployment by ID.
promote-prod id:
    @node scripts/release.mjs promote-prod {{quote(id)}}

# Wait for the schema, confirm the build, then separately confirm promotion.
release:
    @node scripts/release.mjs release
