FROM node:26-alpine AS packages
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM packages AS build
COPY src/workflow.ts src/
COPY web web
COPY tsconfig.json ./
# Only the server's own packages go into the final image.
RUN npm run build && npm prune --omit=dev

FROM node:26-alpine
# The app doesn't use npm once it's built, and npm's own packages often have known vulnerabilities.
RUN apk upgrade --no-cache && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
# Lets the app verify an Amazon RDS database's certificate.
ADD --chmod=444 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem rds-ca.pem
COPY migrations ./migrations
COPY src ./src
USER node
EXPOSE 8080
CMD ["node", "src/server.ts"]
