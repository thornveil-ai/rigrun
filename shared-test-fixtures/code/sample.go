package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"sync"
	"time"
)

// Well represents an oil well with real-time sensor data.
type Well struct {
	ID       string    `json:"id"`
	Name     string    `json:"name"`
	DepthFt  float64   `json:"depth_ft"`
	Status   string    `json:"status"`
	UpdateAt time.Time `json:"updated_at"`
}

// WellReader provides an interface for reading well data.
type WellReader interface {
	GetWell(ctx context.Context, id string) (*Well, error)
	ListWells(ctx context.Context) ([]*Well, error)
}

type wellService struct {
	mu    sync.RWMutex
	wells map[string]*Well
}

func NewWellService() WellReader {
	return &wellService{wells: make(map[string]*Well)}
}

func (s *wellService) GetWell(ctx context.Context, id string) (*Well, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	well, ok := s.wells[id]
	if !ok {
		return nil, fmt.Errorf("well %q not found", id)
	}
	return well, nil
}

func (s *wellService) ListWells(ctx context.Context) ([]*Well, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	result := make([]*Well, 0, len(s.wells))
	for _, w := range s.wells {
		result = append(result, w)
	}
	return result, nil
}

func handleGetWell(svc WellReader) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		well, err := svc.GetWell(r.Context(), id)
		if err != nil {
			http.Error(w, err.Error(), http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(well)
	}
}

func streamReadings(ctx context.Context, wellID string, ch chan<- float64) {
	defer close(ch)
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			ch <- 4650.0 // simulated pressure reading
		}
	}
}
