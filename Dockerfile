FROM node:20-alpine
ARG SERVICE_DIR
WORKDIR /app
COPY ${SERVICE_DIR}/package*.json ./
RUN npm install --omit=dev
COPY ${SERVICE_DIR}/src ./src
COPY shared ./shared
COPY frontend /frontend
ENV SERVICE_DIR=${SERVICE_DIR}
CMD ["node", "src/index.js"]
