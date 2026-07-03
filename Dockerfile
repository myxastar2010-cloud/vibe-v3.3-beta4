# syntax=docker/dockerfile:1
#
# Vibe — образ для SnapDeploy (и любого Docker-хостинга).
# Оптимизирован под БЕСПЛАТНЫЙ тариф SnapDeploy: 512 МБ RAM, 0.25 vCPU.
# Лёгкая база alpine + только production-зависимости + запуск от non-root.

FROM node:20-alpine

# Рабочая директория внутри контейнера
WORKDIR /app

# Прод-режим: Express/Socket.IO отключают лишнюю отладку, меньше памяти
ENV NODE_ENV=production
# Ограничиваем кучу V8, чтобы на 512 МБ сервер не убивался за OOM.
# ~400 МБ на кучу, остальное — на буферы сокетов и системные нужды.
ENV NODE_OPTIONS=--max-old-space-size=400

# 1) Сначала манифесты — слой с зависимостями кэшируется и не пересобирается,
#    пока package*.json не изменились (быстрые повторные деплои).
COPY package.json package-lock.json* ./
# Ставим ТОЛЬКО production-зависимости (без socket.io-client из devDependencies).
# npm install (а НЕ npm ci): не падает, если package-lock.json слегка разошёлся
# с package.json — сам примиряет их. Чистим кэш npm в том же слое — образ меньше.
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force

# 2) Копируем исходники приложения (см. .dockerignore — лишнее не попадёт)
COPY . .

# Запуск от встроенного непривилегированного пользователя (безопаснее)
USER node

# SnapDeploy пробрасывает свой порт через переменную окружения PORT.
# Сервер уже слушает process.env.PORT || 3000. EXPOSE — значение по умолчанию.
EXPOSE 3000

# Проверка живости: платформа/Docker периодически дёргают /healthz.
# ${PORT:-3000} раскрывается в рантайме (shell-форма).
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -q --spider "http://127.0.0.1:${PORT:-3000}/healthz" || exit 1

# Запускаем сервер напрямую (один процесс = меньше памяти, чем через npm)
CMD ["node", "server.js"]
