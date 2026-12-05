# Throwaway helper for git over SSH to the company GitLab; one container per git_remote call.
FROM alpine:3.22
RUN apk add --no-cache git openssh-client && addgroup -g 10001 herald && adduser -D -u 10001 -G herald -h /tmp herald
USER 10001:10001
