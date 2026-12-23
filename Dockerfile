FROM node:24-alpine

# Install ffmpeg and required system packages
RUN apk add --no-cache ffmpeg git curl

WORKDIR /app

# Copy package manifests and install dependencies
COPY package*.json ./
RUN npm ci --omit=dev

# Copy application source code
COPY . .

# Set production environment
ENV NODE_ENV=production

# Run the bot
CMD ["npm", "start"]
