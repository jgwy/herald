# Egress proxy for Herald's isolated workers: public sites read-only, optional intranet hosts via a configurable proxy.
FROM python:3.13-slim
RUN pip install --no-cache-dir mitmproxy==12.2.3 && useradd -m -u 10002 egress && mkdir -p /out /home/egress/.mitmproxy && chown egress /out /home/egress/.mitmproxy
COPY policy.py /opt/egress/policy.py
COPY entrypoint.sh /usr/local/bin/egress-entrypoint
RUN chmod 755 /usr/local/bin/egress-entrypoint
USER egress
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/egress-entrypoint"]
