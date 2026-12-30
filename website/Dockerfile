FROM nginx:1.27-alpine

COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY index.html api.html join.html join.css join.js join.webmanifest serve.html style.css app.js mesh.html mesh.js world-map.css world-map.js js-flag.js /usr/share/nginx/html/
COPY assets /usr/share/nginx/html/assets/
COPY serve /usr/share/nginx/html/serve

RUN mkdir -p /usr/share/nginx/downloads
