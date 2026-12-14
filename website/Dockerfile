FROM nginx:1.27-alpine

COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY index.html api.html style.css app.js js-flag.js /usr/share/nginx/html/
COPY assets /usr/share/nginx/html/assets/

RUN mkdir -p /usr/share/nginx/downloads
