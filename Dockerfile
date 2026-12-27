FROM node:20-alpine
WORKDIR /app
COPY package.json ./
COPY server.js ./
# Hugging Face Space 固定用 7860；Render 会用自己的 PORT 环境变量覆盖这个默认值
ENV PORT=7860
EXPOSE 7860
CMD ["node","server.js"]
