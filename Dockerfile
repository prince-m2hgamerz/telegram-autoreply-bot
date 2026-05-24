FROM node:20-alpine

WORKDIR /app

COPY package.json .
RUN npm install --production

COPY src/ ./src/

# Railway & Fly.io inject env vars at runtime — no .env file needed
CMD ["node", "src/bot.js"]
