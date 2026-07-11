FROM node:22-alpine

WORKDIR /app
COPY backend/package.json ./backend/package.json
COPY backend ./backend
COPY frontend ./frontend

WORKDIR /app/backend
ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "server.js"]
