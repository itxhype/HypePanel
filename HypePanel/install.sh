#!/bin/bash

CYAN='\033[0;36m'
BLUE='\033[0;34m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

REPO_URL="https://github.com/ItxHype/HypePanel.git"

print_banner() {
  clear
  echo -e "${CYAN}"
  echo "  _   _                   ____                  _ "
  echo " | | | |_   _ _ __   ___ |  _ \ __ _ _ __   ___| |"
  echo " | |_| | | | | '_ \ / _ \| |_) / _\` | '_ \ / _ \ |"
  echo " |  _  | |_| | |_) |  __/|  __/ (_| | | | |  __/ |"
  echo " |_| |_|\__, | .__/ \___||_|   \__,_|_| |_|\___|_|"
  echo "        |___/|_|      Official Installer v3.0     "
  echo -e "${NC}"
  echo -e "${BLUE}====================================================${NC}"
  echo -e "${YELLOW}⚡ Hybrid Cloud & Game Panel (Docker + Non-Docker)${NC}"
  echo -e "${BLUE}====================================================${NC}"
  echo ""
}

if [ "$EUID" -ne 0 ]; then
  echo -e "${RED}[Error] Please run as root: sudo su${NC}"
  exit 1
fi

install_deps() {
  echo -e "${YELLOW}[*] Installing dependencies...${NC}"
  apt update -y && apt install -y curl git unzip tar ufw
  if ! command -v node &> /dev/null; then
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
    apt install -y nodejs
  fi
}

install_panel() {
  echo -e "${CYAN}>>> Installing HypePanel v3.0...${NC}"
  install_deps
  read -p "Panel Port [Default: 3000]: " PANEL_PORT
  PANEL_PORT=${PANEL_PORT:-3000}
  read -p "Admin Password [Default: admin123]: " ADMIN_PASS
  ADMIN_PASS=${ADMIN_PASS:-admin123}
  read -p "Admin API Key [Default: hype_live_987654321]: " API_KEY
  API_KEY=${API_KEY:-hype_live_987654321}

  mkdir -p /var/www/hypepanel /var/lib/hypepanel/backups /var/lib/hypepanel/servers
  cd /var/www/hypepanel
  if [ -d ".git" ]; then
    git pull
  else
    git clone "$REPO_URL" .
  fi
  npm install

  FORCE_NAT="false"
  grep -q "FORCE_NATIVE=true" /etc/environment 2>/dev/null && FORCE_NAT="true"

  cat <<EOF > /etc/systemd/system/hypepanel.service
[Unit]
Description=HypePanel Control Panel
After=network.target

[Service]
Type=simple
User=root
WorkingDirectory=/var/www/hypepanel
Environment=PORT=$PANEL_PORT
Environment=ADMIN_PASS=$ADMIN_PASS
Environment=HYPE_API_KEY=$API_KEY
Environment=FORCE_NATIVE=$FORCE_NAT
ExecStart=/usr/bin/node /var/www/hypepanel/server.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

  systemctl daemon-reload
  systemctl enable --now hypepanel
  ufw allow "$PANEL_PORT"/tcp >/dev/null 2>&1
  IP=$(curl -s ifconfig.me)
  echo -e "${GREEN}✅ HypePanel LIVE: http://$IP:$PANEL_PORT | Pass: $ADMIN_PASS${NC}"
}

install_node() {
  echo -e "${CYAN}>>> Installing HypeNode...${NC}"
  install_deps
  echo ""
  echo "  [1] Docker Mode (KVM / Dedicated VPS)"
  echo "  [2] Native Mode (Non-Docker / OpenVZ / LXC VPS)"
  read -p "Select Mode [1-2]: " MODE
  if [ "$MODE" == "1" ]; then
    if ! command -v docker &> /dev/null; then
      curl -fsSL https://get.docker.com | sh
      systemctl enable --now docker
    fi
    chmod 666 /var/run/docker.sock
    sed -i '/FORCE_NATIVE/d' /etc/environment
    echo -e "${GREEN}✅ HypeNode configured in DOCKER MODE!${NC}"
  else
    apt install -y openjdk-21-jre-headless python3 python3-pip screen
    mkdir -p /var/lib/hypepanel/servers
    grep -q "FORCE_NATIVE=true" /etc/environment || echo "FORCE_NATIVE=true" >> /etc/environment
    echo -e "${GREEN}✅ HypeNode configured in NATIVE (NON-DOCKER) MODE!${NC}"
  fi
}

setup_cloudflare() {
  echo -e "${CYAN}>>> Setting up Cloudflare Tunnel...${NC}"
  if ! command -v cloudflared &> /dev/null; then
    curl -L --output cf.deb https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb
    dpkg -i cf.deb && rm -f cf.deb
  fi
  read -p "Paste Cloudflare Tunnel Token: " CF_TOKEN
  [ -z "$CF_TOKEN" ] && return
  cloudflared service uninstall >/dev/null 2>&1
  cloudflared service install "$CF_TOKEN"
  systemctl enable --now cloudflared
  echo -e "${GREEN}✅ Cloudflare Tunnel Connected!${NC}"
}

uninstall_all() {
  echo -e "${RED}>>> Uninstalling HypePanel...${NC}"
  systemctl stop hypepanel >/dev/null 2>&1
  systemctl disable hypepanel >/dev/null 2>&1
  rm -rf /etc/systemd/system/hypepanel.service /var/www/hypepanel
  sed -i '/FORCE_NATIVE/d' /etc/environment
  cloudflared service uninstall >/dev/null 2>&1
  systemctl daemon-reload
  echo -e "${GREEN}✅ HypePanel Uninstalled.${NC}"
}

while true; do
  print_banner
  echo -e "${CYAN}Select an option:${NC}"
  echo -e "  ${GREEN}1.${NC} Install Panel"
  echo -e "  ${GREEN}2.${NC} Install Node"
  echo -e "  ${GREEN}3.${NC} Install Both"
  echo -e "  ${GREEN}4.${NC} Setup Cloudflare"
  echo -e "  ${RED}5.${NC} Uninstall"
  echo -e "  ${YELLOW}0.${NC} Exit"
  echo ""
  read -p "Enter choice [0-5]: " OPT
  case $OPT in
    1) install_panel; break ;;
    2) install_node; break ;;
    3) install_node; install_panel; break ;;
    4) setup_cloudflare; break ;;
    5) uninstall_all; break ;;
    0) exit 0 ;;
    *) echo "Invalid option"; sleep 1 ;;
  esac
done
