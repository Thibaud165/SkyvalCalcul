# Skyval Calcul : Ollama + petit serveur Node (interface web et lien avec Atlas) dans un seul conteneur
FROM node:22-slim AS node
# Ollama récent : le registre d'Ollama refuse les modèles actuels aux versions trop anciennes (erreur 412)
FROM ollama/ollama:0.40.12
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && ln -sf ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx
# Sessions du PDG de Skyval (app/clients.mjs), seulement sur les PC que l'admin de Skyval met en « Clients » :
# sshfs pour monter le dossier d'Atlas, Claude Code, et les modules des outils de Skyval pour ce processeur
# (captures avec Chromium, images avec sharp). Rien de tout ça ne tourne sur un PC qui n'est pas en « Clients »
RUN apt-get update && apt-get install -y --no-install-recommends openssh-client sshfs fuse3 curl git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL https://claude.ai/install.sh | bash && cp -L /root/.local/bin/claude /usr/local/bin/claude && claude --version
COPY app/outils-package.json /opt/skyval-outils/package.json
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN cd /opt/skyval-outils && npm install --omit=dev --no-audit --no-fund && npx playwright install --with-deps chromium \
 && rm -rf /var/lib/apt/lists/* /root/.npm
COPY app /app
ENV DATA=/data
VOLUME /data
EXPOSE 8642
ENTRYPOINT ["node", "/app/serveur.mjs"]
