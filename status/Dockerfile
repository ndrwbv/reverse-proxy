FROM node:24-alpine

WORKDIR /app
COPY server.js bird-pizza.js bird-pizza-login.js ./
COPY users.json ./users.json

USER root
EXPOSE 8080
CMD ["node", "server.js"]
