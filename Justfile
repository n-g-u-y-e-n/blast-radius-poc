# Task runner for the Enterprise Backstage + Self-Hosted Git + Service Herd PoC

default: up

# Boot the full Docker Compose stack (Git Server + Live Backstage + 8-Service Herd + PR Webhook Bot)
up:
    docker compose up -d

# Tear down the Docker Compose stack cleanly (ephemeral in-memory state reset)
down:
    docker compose down -v

# Tail logs across Backstage, Webhook Bot, and Seeders
logs:
    docker compose logs -f backstage blast-radius-bot git-pr-seeder

# Query the LIVE Dockerized Backstage API and print the GitLab/Git MR Blast-Radius report in terminal
live-demo:
    node src/live-backstage-demo.ts

# Run the standalone zero-Docker in-memory CLI simulation
demo:
    node src/cli-demo.ts

# Run automated integration tests
test:
    node --test test/poc.test.ts
