create database stickermaker;

use stickermaker;

CREATE TABLE stickermaker.stickers (
  id INT AUTO_INCREMENT PRIMARY KEY,
  contact_name VARCHAR(255) NOT NULL,
  contact_id VARCHAR(255) NOT NULL,
  is_group BOOLEAN NOT NULL,
  group_name VARCHAR(255),
  is_sound TINYINT(1) NOT NULL DEFAULT 0,
  audio_file_name VARCHAR(255) NULL,
  file_name VARCHAR(255) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_contact_id ON stickermaker.stickers(contact_id);

CREATE INDEX idx_contact_created_at ON stickermaker.stickers(contact_id, created_at);