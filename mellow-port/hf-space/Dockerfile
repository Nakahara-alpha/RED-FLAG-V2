# RED FLAG on a Hugging Face Space (Docker SDK, free cpu-basic).
# Stock Mellow-MD + the RED FLAG pack, started by run.mjs, which keeps the
# WhatsApp session and data in the Storage Bucket mounted at /data.
FROM node:22-bookworm

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg git curl unzip ca-certificates python3 \
 && rm -rf /var/lib/apt/lists/*

# Spaces run the container as uid 1000 — the image's "node" user.
USER node
ENV HOME=/home/node TZ=Africa/Lagos
WORKDIR /home/node/app

# Edit DEPLOY.txt to force a fresh build that picks up the newest pack.
COPY --chown=node:node DEPLOY.txt ./

RUN git clone --depth 1 https://github.com/DemmyJay-99/Mellow-MD.git mellow-md
WORKDIR /home/node/app/mellow-md
RUN yarn install --frozen-lockfile --network-timeout 600000 && yarn cache clean

ARG RF=https://github.com/Nakahara-alpha/RED-FLAG-V2/raw/claude/repo-exploration-g1191y/mellow-port
RUN curl -fsSL "$RF/nexus-powerpack.zip" -o /tmp/rf.zip \
 && unzip -oq /tmp/rf.zip -d . && rm /tmp/rf.zip \
 && curl -fsSL "$RF/hf-space/run.mjs" -o /home/node/app/run.mjs

EXPOSE 7860
CMD ["node", "/home/node/app/run.mjs"]
