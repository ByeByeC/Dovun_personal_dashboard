# Inside the existing TLS vhost. Forward no Hub cookies or client addresses.
location ^~ /phone/ {
    access_log off;
    error_log /dev/null crit;
    client_max_body_size 1k;
    if ($request_method !~ ^(GET|HEAD)$) { return 405; }
    if ($args != "") { return 404; }
    if ($uri = /phone/) { return 302 /phone/mobile.html; }
    proxy_pass http://127.0.0.1:12746;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header Cookie "";
    proxy_set_header Referer "";
    proxy_set_header X-Forwarded-For "";
    proxy_set_header Upgrade $http_upgrade;
    set $dovun_phone_connection close;
    if ($http_upgrade = websocket) { set $dovun_phone_connection upgrade; }
    proxy_set_header Connection $dovun_phone_connection;
    # Only the desktop listener presents its dedicated registration.
    set $phone_registration "";
    if ($uri ~ ^/phone/(signal|pipe)$) { set $phone_registration $http_authorization; }
    proxy_set_header Authorization $phone_registration;
    proxy_hide_header Set-Cookie;
    proxy_buffering off;
    proxy_read_timeout 65s;
    proxy_send_timeout 30s;
}
